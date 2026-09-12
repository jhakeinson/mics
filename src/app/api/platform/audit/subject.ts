import type { PlatformPermission } from "@/lib/auth/platform";
// The registry's own narrow file: it declares the keys and nothing else, so
// naming one here pulls in neither the OpenFeature SDK nor the flag module
// (CODING_STANDARDS 6.6).
import { isFeatureFlagKey } from "@/lib/feature-flags/registry";
import {
  auditEntityLabel,
  AUDIT_ENTITY_TYPES,
  type AuditEntityType,
} from "@/modules/audit/contract";

import type { AuditSubjectPayload } from "../../audit-logs/subject";

/**
 * What a platform entry is about, and whether this reader can go and look
 * (§46, §21.4; #108) — `src/app/api/audit-logs/subject.ts`'s counterpart for
 * the trail that belongs to no municipality.
 *
 * It answers in that file's `AuditSubjectPayload`, which is the point of having
 * it at all: one payload shape means `@/components/audit` renders a platform
 * entry and a tenant entry through the same component, which is #108's "the
 * same actor, role, action and labelled diff as tenant entries". What differs
 * is the two questions underneath — *what* the entry concerns is resolved
 * against the register rather than against a tenant's tables
 * (`@/modules/audit/platform-subjects`), and *whether a link is offered* turns
 * on §21.4's grants rather than on §21.3's.
 *
 * **The four conditions a link must satisfy are that file's and are not
 * re-argued here**, except where the answer differs:
 *
 * 1. There is a surface showing that record. Two of §46's eleven entity types
 *    can appear on this trail and both have one.
 * 2. The reader holds what that surface requires — and *scope* has no second
 *    half to check here, which is §21.4 rather than a rule relaxed: a platform
 *    context carries no `scope` field at all, because a platform operation does
 *    not reach a municipality's rows through it (§20.2). The permission is the
 *    whole of the pairing, and it is a `PlatformPermission`: an organization
 *    permission cannot appear in this map, so no link here can be granted by a
 *    membership.
 * 3. That surface is there for them. §33's capabilities gate *tenant* surfaces
 *    and neither platform console page has one — §36's own board is what
 *    administers the flags, so gating it on one would be circular. There is
 *    therefore no capability set on a platform reader, and deliberately not an
 *    empty one to be filled in later: a flag decides whether a capability exists
 *    for a municipality, and this surface belongs to no municipality
 *    (CODING_STANDARDS 1.5, ADR-0013).
 * 4. The subject is still nameable. Both links need it, for different reasons
 *    the map states.
 *
 * Offering the link is a UX decision either way and stops nobody: both consoles
 * run their own §21.4 check (§63, CODING_STANDARDS 1.6).
 */

/**
 * Who the entry is being serialised for, as the one question a link asks about
 * them on this surface.
 *
 * No `context` and no `capabilities`, unlike `AuditReader` — the first because
 * a `PlatformContext` carries no permissions to read, the second because
 * nothing here is gated on a flag. What is left is the set of §21.4 grants the
 * request's actor holds, resolved once in the route.
 */
export type PlatformAuditReader = {
  readonly permissions: ReadonlySet<PlatformPermission>;
};

/**
 * Where each entity type's record is read on the platform console, or `null`
 * where it is not read there.
 *
 * Total over `AUDIT_ENTITY_TYPES` for the reason the tenant map is: a twelfth
 * entity type arrives linkless by being declared linkless rather than by nobody
 * noticing. Nine of the eleven are null because no entry of that type reaches
 * this trail at all — `@/modules/audit/platform-subjects` says which is which
 * and why, and it is the file to change if a writer ever starts filing one of
 * them against no municipality.
 */
type PlatformSubjectLink = {
  /**
   * The record's address, or null when there is nothing to spell one with.
   *
   * It takes the resolved *name* as well as the id, which the tenant map's does
   * not need: §36's rollout page is addressed by a flag's key, and the key is
   * what the subject lookup resolved.
   */
  readonly href: (entityId: string | null, name: string | null) => string | null;
  /** The surface's own §21.4 grant. */
  readonly permission: PlatformPermission;
};

const PLATFORM_SUBJECT_LINKS: Readonly<Record<AuditEntityType, PlatformSubjectLink | null>> = {
  /**
   * §57's register, which is where a municipality's record is read — there is
   * no per-municipality page, so the address is the list, exactly as a
   * barangay's is `/settings/barangays` on the tenant side.
   *
   * `municipality.read` is what `src/app/platform/municipalities/page.tsx`
   * requires. The name having resolved is the second half: a municipality the
   * register can no longer name is one the register is not showing, and a link
   * to a list a record is not on is a link to somewhere the reader's question
   * is not answered.
   */
  municipality: {
    href: () => "/platform/municipalities",
    permission: "municipality.read",
  },

  /**
   * §36's rollout page for the key the entry named — the one per-record address
   * on the platform console, and the reason `href` takes the name.
   *
   * `isFeatureFlagKey` before the address is spelled, because that page
   * `notFound()`s for a key the registry does not declare and a flag can be
   * withdrawn from it while its `feature_flag.*` entries remain. Offering a
   * link that is known to answer 404 is how a reader learns the trail's links
   * are broken.
   */
  feature_flag: {
    href: (_entityId, name) =>
      name !== null && isFeatureFlagKey(name) ? `/platform/feature-flags/${name}` : null,
    permission: "platform.feature_flag.read",
  },

  /* The nine below never appear on this trail — see `platform-subjects.ts`. */
  resident: null,
  barangay: null,
  user: null,
  user_invitation: null,
  branding: null,
  /**
   * Null, and the one worth naming: `municipality_domain.assigned` is a
   * platform administrator's write that belongs to the municipality it was made
   * for, so it is read in that municipality's viewer and never reaches this one
   * (#29).
   */
  municipality_domain: null,
  duplicate_candidate: null,
  duplicate_scoring: null,
  classification_thresholds: null,
};

function linkFor(entityType: string): PlatformSubjectLink | null {
  // `entity_type` is a text column, so a row written by a newer deployment can
  // name something this build has never heard of. It has no surface here.
  return (AUDIT_ENTITY_TYPES as readonly string[]).includes(entityType)
    ? PLATFORM_SUBJECT_LINKS[entityType as AuditEntityType]
    : null;
}

/**
 * The entry's subject as this platform reader is served it.
 *
 * Pure and synchronous, as the tenant's is and for the same reason: the name
 * was resolved once for the page and the grants once for the request, so
 * serialising a hundred entries asks nothing and awaits nothing.
 */
export function platformAuditSubjectPayload(
  entry: { readonly entityType: string; readonly entityId: string | null },
  reader: PlatformAuditReader,
  name: string | null,
): AuditSubjectPayload {
  const link = linkFor(entry.entityType);
  const reachable = link !== null && reader.permissions.has(link.permission) && name !== null;

  return {
    kind: auditEntityLabel(entry.entityType),
    name,
    href: reachable ? link.href(entry.entityId, name) : null,
  };
}
