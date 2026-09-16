import { mayReadSettings } from "@/app/api/settings/authorize";
import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import {
  auditEntityLabel,
  auditEntityTypeOf,
  type AuditEntityType,
} from "@/modules/audit/contract";
// The narrow capability file, which imports nothing but the registry's key
// type — naming §33's gate here pulls neither the OpenFeature SDK nor the
// residents module in (CODING_STANDARDS 6.6).
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

/**
 * What an entry is about, and whether this reader can go and look (§46; #106).
 *
 * Two questions that read as one on screen and are not one at all. *What* the
 * entry concerns is a fact about the row, resolved against the tenant's own
 * tables in `@/modules/audit/subjects`. *Whether a link is offered* is a fact
 * about the reader, and it is decided here, on the server, at serialisation —
 * never in the component, which would be deciding it after the address had
 * already been sent.
 *
 * **The viewer does not manufacture a URL it has not established the reader
 * can follow.** Four things have to be true before one is put on the wire:
 *
 * 1. There is a surface in this application that shows that record. For most
 *    of §46's eleven entity types there is not, and those entries are
 *    deliberately linkless — see `SUBJECT_LINKS` for each one's reason.
 * 2. The reader holds what that surface requires — the permission *and* the
 *    scope, always both (CODING_STANDARDS 1.3, 1.4). The pairings are taken
 *    from the authorizer the surface itself uses wherever one exists, so the
 *    trail cannot offer a link to a page that would refuse it. A municipal
 *    employee holds `org:audit:read` and `org:resident:read` but not
 *    `org:user:read`, so a `user.assigned` entry offers them no link where it
 *    offers a municipal administrator one — which is §21.3 showing through
 *    rather than a rule invented here.
 * 3. That surface is *there* for them. §33's gate is a separate question from
 *    §21.3's grant and is asked separately (CODING_STANDARDS 1.5): a tenant
 *    without `resident_registry` has no `/residents/[id]` at all, and the
 *    trail still holds the `resident.*` entries written while it did. Without
 *    this the viewer would offer such a municipality a page of links every one
 *    of which answers 404.
 * 4. The subject is still there, where the surface would be showing that
 *    particular record. A name that did not resolve means the row is gone, or
 *    belongs to another tenant, or is outside this reader's scope, and all
 *    three are "no link" (`resolveAuditSubjects` argues why they are one
 *    answer).
 *
 * Offering the link is a UX decision either way and stops nobody: every one of
 * these surfaces refuses the caller independently, on its own checks (§63,
 * CODING_STANDARDS 1.6). What it prevents is a reader being taught that the
 * trail's links are broken.
 */

/**
 * Who the entry is being serialised for, as the two questions a link asks
 * about them: what they hold, and what is there for them to open.
 *
 * One object rather than two arguments because both are facts about the
 * request that are resolved *once* and then used per entry — the capabilities
 * in particular are an `await` that must not happen inside a page's `map`.
 * `src/app/api/audit-logs/reader.ts` is the one place it is built.
 */
export type AuditReader = {
  /** The reader's own context, for §21.3's grants and §22's scope. */
  readonly context: RequestContext;
  /**
   * The §33 capabilities available *to this reader* — their municipality's,
   * narrowed by §27's role targeting, which is part of the evaluation. Only
   * the ones a link depends on (`AUDIT_LINK_CAPABILITIES` below) and nothing
   * wider, and per request rather than per tenant; `./reader.ts` says why that
   * distinction is load-bearing.
   */
  readonly capabilities: ReadonlySet<FeatureFlagKey>;
};

export type AuditSubjectPayload = {
  /**
   * What kind of thing the entry is about, in the reader's words — "Resident",
   * "Classification thresholds". Never the stored `entity_type`, unless this
   * build has no label for it (`auditEntityLabel`).
   */
  readonly kind: string;
  /**
   * The record's own name, or null when this tenant cannot name it.
   *
   * Null is not an error and is the ordinary state of several entity types:
   * the municipality's branding, its thresholds and its duplicate scoring are
   * each singular and `kind` is already the whole of what there is to say.
   */
  readonly name: string | null;
  /** Where this reader may read the record, or null — see the file's comment. */
  readonly href: string | null;
};

/**
 * Where each entity type's record is read, or `null` where this application
 * has no surface showing it.
 *
 * Total over `AUDIT_ENTITY_TYPES`, so a twelfth entity type is a compile error
 * here — a new kind of entry arrives linkless by being declared linkless,
 * rather than by nobody noticing.
 */
type SubjectLink = {
  /** The record's address, or null when the row carries no id to spell one with. */
  readonly href: (entityId: string | null) => string | null;
  /** The surface's own pairing: the permission *and* the scope it requires. */
  readonly mayFollow: (context: RequestContext) => boolean;
  /**
   * The §33 capability the destination exists behind, where it has one.
   *
   * Absent from every link but the resident's, and that is the honest state of
   * §88 rather than an omission: the settings screens are core and gated on
   * nothing. A flag grants nothing either way — it decides whether the page is
   * there at all, which is a different question from whether this reader may
   * open it (CODING_STANDARDS 1.5, ADR-0013).
   */
  readonly capability?: FeatureFlagKey;
  /**
   * Whether the link needs the subject to still be nameable.
   *
   * True wherever the destination shows *that record* — a link to a staff list
   * a deactivated-and-purged user is no longer on is a link to somewhere the
   * reader's question is not answered. False for the municipality's singular
   * settings screens, which always exist and are always the subject: there is
   * no row there to have gone.
   */
  readonly needsSubject: boolean;
};

const SUBJECT_LINKS: Readonly<Record<AuditEntityType, SubjectLink | null>> = {
  /**
   * The only per-record address in the application, and the one §46's reader
   * most often wants.
   *
   * The pairing is `mayReadResidents`'s, spelled out rather than imported, and
   * that is the one rule this file restates instead of sharing.
   * `src/app/api/residents/authorize.ts` reaches `@/modules/residents` and
   * `@/modules/feature-flags` for §33's gate, and those barrels carry the
   * database — which would put an environment behind `auditEntryPayload`, a
   * pure per-entry mapper unit-tested without one (CODING_STANDARDS 8.1,
   * `tests/unit/audit-entry-payload.test.ts`). `mayReadSettings` below is
   * imported, because that file reaches nothing.
   *
   * The drift it risks is real and bounded, and it is the same trade
   * `src/app/api/settings/authorize.ts` documents: a viewer that offered a link
   * the resident page refuses is a worse page and not a hole, because that page
   * refuses independently (§63, CODING_STANDARDS 1.6).
   *
   * The *scope* half is then made twice over, which is not redundancy: this
   * asks whether the reader may read residents at all, and the name having
   * resolved asks whether their scope reaches this one —
   * `resolveAuditSubjects` narrows residents by `actorScoped`, so a resident of
   * another barangay has no name here and therefore no link (§22.1).
   */
  resident: {
    href: (entityId) => (entityId === null ? null : `/residents/${entityId}`),
    mayFollow: (context) =>
      hasPermission(context, "org:resident:read") && context.scope !== null,
    capability: RESIDENT_REGISTRY_FLAG,
    needsSubject: true,
  },

  /**
   * §55's roster, which is where a barangay's record is read — there is no
   * per-barangay page. `org:barangay:read` *and* a municipality-wide scope,
   * which is what `src/app/settings/barangays/access.ts` requires: a
   * barangay-scoped actor reaches no row there and so reaches no page, and a
   * barangay administrator does not hold the permission either.
   */
  barangay: {
    href: () => "/settings/barangays",
    mayFollow: (context) =>
      hasPermission(context, "org:barangay:read") && context.scope?.kind === "MUNICIPALITY",
    needsSubject: true,
  },

  /**
   * §56's staff table, likewise the only surface a user's record is on.
   *
   * Any scope, not a municipality-wide one: `src/app/settings/users/access.ts`
   * lets a barangay administrator read their own barangay's staff, and the
   * entries they can reach at all are their own barangay's.
   */
  user: {
    href: () => "/settings/users",
    mayFollow: (context) =>
      hasPermission(context, "org:user:read") && context.scope !== null,
    needsSubject: true,
  },

  /** No surface: an invitation is Clerk's and this application has no page for one. */
  user_invitation: null,

  /**
   * §17's editor, which *is* the record: there is one branding row per
   * municipality and the page shows its current values.
   *
   * `org:branding:update` and not `read`, because that is what
   * `src/app/settings/branding/page.tsx` requires — the screen is the editor,
   * and a municipal employee holding neither is offered nothing.
   */
  branding: {
    href: () => "/settings/branding",
    // The scope half as well as the permission, because
    // `src/app/settings/branding/page.tsx` requires both. §21.2 gives every
    // holder of `org:branding:update` a municipality-wide scope today, so this
    // narrows nobody — and spelling it is what keeps that a fact about the
    // matrix rather than an assumption this file has quietly made.
    mayFollow: (context) =>
      hasPermission(context, "org:branding:update") &&
      context.scope?.kind === "MUNICIPALITY",
    needsSubject: false,
  },

  /** No surface: §18's hostnames are administered from the platform console. */
  municipality_domain: null,

  /**
   * No link, and not for want of a page. `/settings/feature-flags` offers the
   * *delegable* keys and nothing else (§36), so an entry naming a key this
   * municipality does not administer would link to a screen that does not hold
   * it. The entry names the key, which is what the reader came for.
   */
  feature_flag: null,

  /** No surface in a tenant's application: the register is the platform's (#108). */
  municipality: null,

  /**
   * No link. §44's queue holds what is *pending*, and an entry exists because
   * a pair was decided — so the one address there is would be the one screen
   * guaranteed not to show it.
   */
  duplicate_candidate: null,

  /**
   * No surface: §42's weights are configured through the API and have no page
   * of their own yet. The entry's diff is where the numbers that moved are.
   */
  duplicate_scoring: null,

  /**
   * §40's editor, and the entry this whole viewer exists to make findable —
   * "why did this resident become a Senior with nobody editing them". It is
   * the municipality's one policy, so there is no row to have gone.
   *
   * `mayReadSettings` is that page's own pairing: `org:setting:read` and a
   * municipality-wide scope. A barangay administrator holds neither half and
   * is offered no link (#76, ADR-0021).
   */
  classification_thresholds: {
    href: () => "/settings/thresholds",
    mayFollow: mayReadSettings,
    needsSubject: false,
  },
  /**
   * No link, for the reason no subject resolves: an export is an event and not
   * a record, so there is nowhere to send a reader (#132). The file itself is
   * gone — it was streamed to whoever took it — and §46 deliberately keeps no
   * copy, so the entry is the whole of what can be shown.
   */
  report_export: null,
};

/**
 * The §33 capabilities any link depends on, derived from the map rather than
 * listed beside it.
 *
 * Derived so that a link given a capability is a capability the reader
 * resolves, without a second list to remember — which is the failure this
 * would otherwise have: a link gated on a flag nobody evaluated would be
 * permanently absent rather than wrongly offered, and nothing would say why.
 */
export const AUDIT_LINK_CAPABILITIES: readonly FeatureFlagKey[] = [
  ...new Set(
    Object.values(SUBJECT_LINKS).flatMap((link) =>
      link?.capability === undefined ? [] : [link.capability],
    ),
  ),
];

function linkFor(entityType: string): SubjectLink | null {
  // `entity_type` is a text column, so a row written by a newer deployment can
  // name something this build has never heard of. It has no surface here, by
  // definition (`@/modules/audit/contract` takes the same view of its labels).
  const known = auditEntityTypeOf(entityType);

  return known === null ? null : SUBJECT_LINKS[known];
}

/**
 * The entry's subject as this reader is served it.
 *
 * `name` is what `resolveAuditSubjects` could put to the id inside the tenant
 * predicate — this function looks nothing up and cannot: a tenant predicate
 * may only be written in a repository (§61, CODING_STANDARDS 1.2). It is pure
 * and synchronous for the same kind of reason: everything a link depends on
 * was resolved once for the request, so serialising a page of a hundred
 * entries asks nothing and awaits nothing.
 */
export function auditSubjectPayload(
  entry: { readonly entityType: string; readonly entityId: string | null },
  reader: AuditReader,
  name: string | null,
): AuditSubjectPayload {
  const link = linkFor(entry.entityType);
  const reachable =
    link !== null &&
    link.mayFollow(reader.context) &&
    (link.capability === undefined || reader.capabilities.has(link.capability)) &&
    !(link.needsSubject && name === null);

  return {
    kind: auditEntityLabel(entry.entityType),
    name,
    href: reachable ? link.href(entry.entityId) : null,
  };
}
