// The registry's own narrow file: it declares the keys and nothing else, so
// naming one here pulls in neither the OpenFeature SDK nor the flag module
// (CODING_STANDARDS 6.6).
import { isFeatureFlagKey } from "@/lib/feature-flags/registry";
import {
  auditEntityLabel,
  auditEntityTypeOf,
  type AuditEntityType,
} from "@/modules/audit/contract";

import type { AuditSubjectPayload } from "../../audit-logs/subject";

/**
 * What a platform entry is about, and where the reader can go and look
 * (§46, §21.4; #108) — `src/app/api/audit-logs/subject.ts`'s counterpart for the
 * trail that belongs to no municipality.
 *
 * It answers in that file's `AuditSubjectPayload`, which is the point of having
 * it at all: one payload shape means `@/components/audit` renders a platform
 * entry and a tenant entry through the same component, which is #108's "the
 * same actor, role, action and labelled diff as tenant entries". What differs is
 * what lies underneath — the name is resolved against the register rather than
 * against a tenant's tables (`@/modules/audit/platform-subjects`), and the link
 * asks a shorter question.
 *
 * **Shorter by two halves, and each absence is §21.4 rather than a check
 * relaxed.** The tenant map weighs four things before it spells an address; this
 * one weighs two.
 *
 * - *Scope* has no half here. A platform context carries no `scope` field at
 *   all, because a platform operation does not reach a municipality's rows
 *   through it (§20.2) — there is nothing to pair the permission with.
 * - *§33's capability* has none either. A flag decides whether a capability
 *   exists **for a municipality** (CODING_STANDARDS 1.5, ADR-0013), and this
 *   surface belongs to none; neither platform console page is gated, and §36's
 *   own board is what administers the flags, so gating it on one would be
 *   circular.
 * - *The permission* is not asked, and this is the one worth stating plainly
 *   rather than leaving as an omission. §21.4's grant is not divisible today:
 *   `platformPermissionsOf` answers with the whole of `PLATFORM_PERMISSIONS` or
 *   with none of it, and `platformRoute` already refused everyone in the second
 *   case before the handler ran. So every reader who reaches this file holds
 *   `municipality.read` and `platform.feature_flag.read` — every grant a link
 *   below could require — and a check against them would be a check that cannot
 *   refuse, dressed as one. The day a narrower platform role exists, the grant
 *   has to reach this file from the request, and `PlatformContext` deliberately
 *   carries no permissions field to bring it (that is §21.4's own design, in
 *   `src/lib/api/platform-route.ts`), so that ticket has a decision to make
 *   here. Leaving a permission on each entry now would not make that decision
 *   any earlier; it would only make this file look as though it had already been
 *   made.
 * - What *is* asked is the two that can actually be false: the entity type has
 *   a surface, and the subject is still nameable there.
 *
 * Offering the link is a UX decision either way and stops nobody: both consoles
 * run their own §21.4 check (§63, CODING_STANDARDS 1.6).
 */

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
   * The record's address, given the name the subject resolved to — or null when
   * there is no address to spell with it.
   *
   * The *name* and not the id, which the tenant map's takes: the only per-record
   * address on the platform console is §36's rollout page, and it is addressed
   * by a flag's key, which is what the lookup resolved. It is only ever called
   * with a name that resolved, which is why it is not nullable.
   */
  readonly href: (name: string) => string | null;
};

const PLATFORM_SUBJECT_LINKS: Readonly<Record<AuditEntityType, PlatformSubjectLink | null>> = {
  /**
   * §57's register, which is where a municipality's record is read — there is
   * no per-municipality page, so the address is the list, exactly as a
   * barangay's is `/settings/barangays` on the tenant side.
   *
   * The name having resolved is what the link waits on: a municipality the
   * register can no longer name is one the register is not showing, and a link
   * to a list a record is not on is a link to somewhere the reader's question is
   * not answered.
   */
  municipality: { href: () => "/platform/municipalities" },

  /**
   * §36's rollout page for the key the entry named — the one per-record address
   * on the platform console, and the reason `href` takes the name.
   *
   * `isFeatureFlagKey` before the address is spelled, because that page
   * `notFound()`s for a key the registry does not declare and a flag can be
   * withdrawn from it while its `feature_flag.*` entries remain. Offering a link
   * that is known to answer 404 is how a reader learns the trail's links are
   * broken.
   */
  feature_flag: {
    href: (name) => (isFeatureFlagKey(name) ? `/platform/feature-flags/${name}` : null),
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
  /**
   * A release has no subject row: `entity_id` is null on every export entry,
   * because a file of the register is not a record a reader can go and look at
   * (#132). The entry's own filters and count are what it is about.
   */
  report_export: null,
};

function linkFor(entityType: string): PlatformSubjectLink | null {
  // `entity_type` is a text column, so a row written by a newer deployment can
  // name something this build has never heard of. It has no surface here.
  const known = auditEntityTypeOf(entityType);

  return known === null ? null : PLATFORM_SUBJECT_LINKS[known];
}

/**
 * The entry's subject as a platform reader is served it.
 *
 * Pure and synchronous, as the tenant's is and for the same reason: the name was
 * resolved once for the whole page, so serialising a hundred entries asks
 * nothing and awaits nothing.
 */
export function platformAuditSubjectPayload(
  entry: { readonly entityType: string },
  name: string | null,
): AuditSubjectPayload {
  const kind = auditEntityLabel(entry.entityType);

  // A subject that did not resolve is linkless before a map is consulted: both
  // destinations show *that record*, and a link to a list a record is not on is
  // a link to somewhere the reader's question is not answered.
  if (name === null) return { kind, name, href: null };

  const link = linkFor(entry.entityType);

  return { kind, name, href: link === null ? null : link.href(name) };
}
