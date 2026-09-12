import { and, inArray, isNull } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { featureFlags, municipalities } from "@/db/schema";
import type { PlatformContext } from "@/lib/api/platform-route";

import { AUDIT_ENTITY_TYPES, type AuditEntityType } from "./contract";
import type { AuditEntry } from "./repository";

/**
 * What a page of §46's *platform* entries is about, in the record's own words
 * (#108) — `./subjects.ts`'s counterpart for the trail that belongs to no
 * municipality.
 *
 * A second file rather than a second branch inside that one, and the reason is
 * the predicate rather than tidiness. Every lookup there carries the tenant
 * predicate, and takes a `ScopedRequestContext` so that it cannot be called
 * without one; nothing here can produce one, because a platform request resolves
 * to no tenant at all (§20.2). `./subjects.ts` says as much at its `municipality`
 * entry: naming a municipality means a lookup `tenantOwned` cannot express,
 * because `municipalities` has no `municipality_id` to filter by and its scope is
 * the `PlatformContext` its repository takes (#29). Keeping the two apart is what
 * makes that structural — neither file can be handed the other's context, so
 * neither can resolve a name through the other's predicate.
 *
 * The design is otherwise `./subjects.ts`'s and is not re-argued here: **one
 * query per entity type present on the page**, never one per row; a subject that
 * does not resolve is *absent* from the answer and the caller renders the
 * entity's label alone; and the map is total over `AUDIT_ENTITY_TYPES`, so a
 * twelfth entity type is a compile error here rather than a page of bare uuids.
 */

/**
 * How one entity type's ids become names on the platform trail, or `null` when
 * the type has no name to resolve *here*.
 *
 * `null` carries a second meaning in this map that it does not carry in
 * `./subjects.ts`, and the comments below say which is which: a type is either
 * nameless everywhere (§44's pair, a municipality's singular settings rows) or
 * it is nameable but **never written with a null municipality**, so no entry of
 * that type reaches this trail to need a name. The second case is the more
 * important one to state, because a reader who found a bare uuid there would be
 * looking at a writer that had started filing tenant events against no tenant.
 */
type PlatformSubjectLookup = (
  context: PlatformContext,
  db: SchemaDatabase,
  ids: readonly string[],
) => Promise<readonly { readonly id: string; readonly name: string }[]>;

const PLATFORM_SUBJECT_LOOKUPS: Readonly<
  Record<AuditEntityType, PlatformSubjectLookup | null>
> = {
  /**
   * §57's register, and the subject of four of this trail's five actions.
   *
   * No predicate at all beyond the ids, which is not a predicate omitted: the
   * register is the table a tenant predicate is *derived from*, so there is no
   * `municipality_id` on it to filter by (`@/modules/municipalities/repository`
   * makes the same argument). What stands in for one is the `PlatformContext`
   * this function cannot be called without.
   *
   * An archived municipality still resolves, and should: the entry that archived
   * it is the one a reader most wants a name on.
   */
  municipality: async (context, db, ids) =>
    db
      .select({ id: municipalities.id, name: municipalities.name })
      .from(municipalities)
      .where(inArray(municipalities.id, ids)),

  /**
   * The key, which is §28's own name for a flag — the same name
   * `./subjects.ts` resolves for a tenant's override, read off the other row.
   *
   * `isNull(municipality_id)` beside the ids, and it is the whole point of
   * doing this here. `feature_flags` stores a key's platform-wide default as a
   * row belonging to no municipality and each tenant's override as a row of its
   * own (§29), so the id on a *platform* entry names the default. Spelling the
   * condition means a row that somehow named an override could not be given a
   * name on this surface — the mirror image of `tenantOwned` refusing to name
   * the default over there.
   */
  feature_flag: async (context, db, ids) =>
    db
      .select({ id: featureFlags.id, name: featureFlags.key })
      .from(featureFlags)
      .where(and(isNull(featureFlags.municipalityId), inArray(featureFlags.id, ids))),

  /**
   * Null because no entry of this type belongs to no municipality: §39's
   * registry is tenant-owned and every `resident.*` write carries the tenant it
   * happened in.
   */
  resident: null,

  /** Null for the same reason: §55's barangays are a municipality's own. */
  barangay: null,

  /** Null likewise — a `users` row *is* a membership of one municipality (§16.2). */
  user: null,

  /**
   * Null twice over: §56.1's invitation writes are filed against the
   * municipality somebody was invited into, even when a platform administrator
   * issued them (`@/modules/users/platform-invitation`), and the rows carry no
   * `entity_id` in any case — an organization invitation is Clerk's and has no
   * MICS uuid (#68).
   */
  user_invitation: null,

  /** Null: §17's branding is one row per municipality, and belongs to it. */
  branding: null,

  /**
   * Null, and this is the one entry worth reading twice.
   *
   * `municipality_domain.assigned` *is* a platform administrator's write, and it
   * is deliberately not on this trail: the writer records the municipality the
   * hostname was given to, because the assignment happened *to* an existing
   * tenant and a domain is tenant-owned (`domainAuditContext` in
   * `@/modules/domains/assignment`, #29). So the entry is read in that
   * municipality's own viewer, where `./subjects.ts` resolves the hostname as
   * its subject, and never reaches this map. A lookup here would be dead code
   * standing where a future reader might take it for evidence that the entry is
   * expected.
   */
  municipality_domain: null,

  /** Null: §44's pair is two residents of one municipality, and has no name of its own. */
  duplicate_candidate: null,

  /** Null: §42's weights are one municipality's own configuration. */
  duplicate_scoring: null,

  /** Null: §40's thresholds likewise — the municipality's one policy. */
  classification_thresholds: null,
};

function lookupFor(entityType: string): PlatformSubjectLookup | null {
  // A row written by a newer deployment can name an entity type this build has
  // never heard of; it simply has no name here (`./contract.ts` and
  // `./subjects.ts` take the same view).
  return (AUDIT_ENTITY_TYPES as readonly string[]).includes(entityType)
    ? PLATFORM_SUBJECT_LOOKUPS[entityType as AuditEntityType]
    : null;
}

/**
 * Every name the platform can put to the page's entries, **keyed by the entry**
 * — the shape `resolveAuditSubjects` answers in, so one serialiser can consume
 * either.
 */
export async function resolvePlatformAuditSubjects(
  context: PlatformContext,
  db: SchemaDatabase,
  entries: readonly AuditEntry[],
): Promise<ReadonlyMap<string, string>> {
  const idsByType = new Map<string, Set<string>>();

  for (const entry of entries) {
    if (entry.entityId === null || lookupFor(entry.entityType) === null) continue;

    const ids = idsByType.get(entry.entityType) ?? new Set<string>();

    ids.add(entry.entityId);
    idsByType.set(entry.entityType, ids);
  }

  const named = await Promise.all(
    [...idsByType].map(async ([entityType, ids]) => {
      // Non-null: only a type with a lookup was put in the map above.
      const rows = await lookupFor(entityType)!(context, db, [...ids]);

      return rows.map((row) => [`${entityType}:${row.id}`, row.name] as const);
    }),
  );

  const byRow = new Map(named.flat());
  const byEntry = new Map<string, string>();

  for (const entry of entries) {
    const name =
      entry.entityId === null ? undefined : byRow.get(`${entry.entityType}:${entry.entityId}`);

    if (name !== undefined) byEntry.set(entry.id, name);
  }

  return byEntry;
}
