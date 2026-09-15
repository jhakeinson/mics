import { inArray } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  barangays,
  featureFlags,
  municipalityDomains,
  residents,
  users,
} from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";

import type { AuditEntry } from "./repository";
import { resolveSubjectNames, type AuditSubjectLookups } from "./subject-resolution";

/**
 * What a page of §46's entries is *about*, in the record's own words (#106).
 *
 * `audit_logs.entity_id` is a bare uuid with no foreign key — it names a row
 * in one of the tables behind §46's entity types, and which one is
 * `entity_type`, a text column. So
 * an entry read off the trail can say "Barangay" and cannot say "San Isidro"
 * without going and looking. This file is the looking — one lookup per entity
 * type, each carrying its own predicate. The *walk* over a page, and the cost
 * model behind it (one query per entity type present, never one per row), is
 * `./subject-resolution.ts`, shared with the platform trail's resolver.
 *
 * **Every lookup carries the tenant predicate**, which is not housekeeping
 * here. The column has no foreign key, so a row naming another municipality's
 * barangay is a row the database would happily store; resolving inside the
 * predicate is what makes such an id yield *no name* rather than a stranger's
 * (§15, §79, CODING_STANDARDS 7.2) — the same reason `actorJoin` in
 * `./repository.ts` resolves the actor through `tenantOwned`.
 *
 * A subject that does not resolve is simply absent from the answer, and the
 * caller renders the entity's label alone. Three different facts arrive at
 * that one outcome and the reader is told the same thing about all three,
 * because it *is* the same thing — this tenant cannot name it:
 *
 * - the row is gone (a barangay deleted, a flag override withdrawn);
 * - the id names another tenant's row, or one the reader's scope does not
 *   reach — a resident of a barangay that is not theirs;
 * - the entity type has no name to look up at all.
 *
 * The caller decides what a missing subject means for a *link*
 * (`src/app/api/audit-logs/subject.ts`), and the answer there is "no link" —
 * which is #106's "one whose subject is gone or out of reach offers no link",
 * falling out of this predicate rather than out of a check somebody remembered.
 */

/**
 * How one of this tenant's entity types becomes a name, or `null` when the type
 * has no name to resolve.
 *
 * Total over `AUDIT_ENTITY_TYPES`, so a thirteenth entity type added to §46's
 * writers is a compile error here rather than a page of bare uuids — the
 * pattern `AUDIT_ENTITIES` uses in `./contract.ts`.
 *
 * `ScopedRequestContext` is the whole of what confines these lookups to the
 * reader: the shape is `./subject-resolution.ts`'s, but the context it is bound
 * to here is one only a tenant route can produce, so none of them can be run
 * for a platform request (ADR-0002, §21.4).
 */
const SUBJECT_LOOKUPS: AuditSubjectLookups<ScopedRequestContext> = {
  /**
   * The one subject narrowed by `actorScoped` rather than by `tenantOwned`.
   *
   * §39's registry is the only one of these tables whose rows a reader's scope
   * divides: a barangay administrator reads their own barangay's residents and
   * not the municipality's (§22.1). Naming one through the wider predicate
   * would put a resident's name in front of somebody the registry refuses it
   * to — through the trail, which is the side door §73 is about.
   *
   * It does not narrow the *page*: the entries were already narrowed by the
   * same scope in `listAuditLogs`, so this cannot subtract an entry, only a
   * name from one.
   */
  resident: async (context, db, ids) => {
    const rows = await db
      .select({
        id: residents.id,
        firstName: residents.firstName,
        lastName: residents.lastName,
      })
      .from(residents)
      .where(actorScoped(context, residents, inArray(residents.id, ids)));

    return rows.map((row) => ({ id: row.id, name: `${row.firstName} ${row.lastName}` }));
  },

  /**
   * `tenantOwned` and not `actorScoped`, and the table is why rather than a
   * decision about who may read it: `barangays` carries no `barangay_id` — it
   * *is* the barangay — so there is no column for the scoped predicate to
   * narrow. The narrowing already happened on the entries, which is where it
   * belongs: a barangay administrator's trail holds their own barangay's rows
   * (§22.1), so the only barangay they can reach a name for is the one they
   * are posted to.
   */
  barangay: async (context, db, ids) =>
    db
      .select({ id: barangays.id, name: barangays.name })
      .from(barangays)
      .where(tenantOwned(context, barangays, inArray(barangays.id, ids))),

  /**
   * The Clerk id, because that is the whole of what the mirror knows.
   *
   * §16.2 mirrors Clerk's assertions about a *membership*; the person's name
   * and email are Clerk's own user record and `users` has never held them.
   * §56's staff table shows the same identifier and says so at
   * `src/app/settings/users/user-table.tsx`, and `AuditActor` says it again
   * about the actor — this is the same fact seen from the other side, the
   * subject rather than the author.
   */
  user: async (context, db, ids) =>
    (
      await db
        .select({ id: users.id, clerkUserId: users.clerkUserId })
        .from(users)
        .where(tenantOwned(context, users, inArray(users.id, ids)))
    ).map((row) => ({ id: row.id, name: row.clerkUserId })),

  /**
   * Null, and it is the entity type rather than the lookup that is missing:
   * `user_invitation` rows carry no `entity_id` at all. An organization
   * invitation is Clerk's and has no MICS uuid, which is why both writers pass
   * `entityId: null` and say so (`@/modules/users/invitation`). Clerk's own id
   * travels in the diff, where §46's reader meets it.
   */
  user_invitation: null,

  /**
   * Null: the subject is this municipality's branding, and there is exactly
   * one of it. `entity_id` names the `municipality_branding` row, and
   * resolving it would answer with a uuid's worth of nothing — "Branding" is
   * already the whole of what there is to say, and `AUDIT_ENTITIES` says it.
   */
  branding: null,

  municipality_domain: async (context, db, ids) =>
    db
      .select({ id: municipalityDomains.id, name: municipalityDomains.hostname })
      .from(municipalityDomains)
      .where(tenantOwned(context, municipalityDomains, inArray(municipalityDomains.id, ids))),

  /**
   * The key, which is §28's own name for a flag and the one an administrator
   * recognises.
   *
   * `feature_flags.municipality_id` is nullable — a platform-wide default
   * belongs to no tenant (§29) — so `tenantOwned` resolves a municipality's
   * *override* row and not the default behind it. That is the right reading
   * here and not a gap: a change to the default is audited against no
   * municipality either (`platformAuditContext`'s null), so such an entry is
   * not in this trail to need a name.
   */
  feature_flag: async (context, db, ids) =>
    db
      .select({ id: featureFlags.id, name: featureFlags.key })
      .from(featureFlags)
      .where(tenantOwned(context, featureFlags, inArray(featureFlags.id, ids))),

  /**
   * Null, and this one is a seam rather than a nothing (#108). A
   * `municipality.*` event is written with `municipalityId: null` — it belongs
   * to the register and not to a tenant (`platformAuditContext`) — so no such
   * entry reaches *this* viewer at all. The platform-scoped trail is where one
   * is read, and naming it there means a lookup `tenantOwned` cannot express:
   * `municipalities` has no `municipality_id` to filter by, and its scope is
   * the `PlatformContext` its repository takes.
   */
  municipality: null,

  /**
   * Null, deliberately, and not for want of a row to read.
   *
   * §44's pair has no name of its own — it is two residents — and naming it
   * would mean joining both and printing two people's names into a line about
   * a third thing. What the entry already carries is better: the decision, in
   * the reader's words, from `changed_fields`.
   */
  duplicate_candidate: null,

  /** Null, as `branding` is: the subject is the municipality's own scoring. */
  duplicate_scoring: null,

  /**
   * Null likewise — and this is §40's entry, the answer to "why did this
   * resident become a Senior with nobody editing them". The subject is the
   * municipality's thresholds, which is what `AUDIT_ENTITIES` calls it, and
   * the numbers that moved are in the diff.
   */
  classification_thresholds: null,
  /**
   * A release has no subject row: `entity_id` is null on every export entry,
   * because a file of the register is not a record a reader can go and look at
   * (#132). The entry's own filters and count are what it is about.
   */
  report_export: null,
};

/**
 * Every name this reader's tenant and scope can put to the page's entries.
 *
 * The walk itself — one query per entity type on the page, the entry-keyed
 * answer, and what an unresolved subject means — is
 * `./subject-resolution.ts`'s, shared with the platform trail's resolver. What
 * stays here is the only part that differs and the only part that is about
 * tenancy: the lookups above, and the context they cannot be run without.
 */
export async function resolveAuditSubjects(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  entries: readonly AuditEntry[],
): Promise<ReadonlyMap<string, string>> {
  return resolveSubjectNames(context, db, entries, SUBJECT_LOOKUPS);
}
