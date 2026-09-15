import type { SchemaDatabase } from "@/db/client";

import { auditEntityTypeOf, type AuditEntityType } from "./contract";
import type { AuditEntry } from "./repository";

/**
 * The walk that turns a page of §46's entries into the names of what they are
 * about — shared by the two resolvers on either side of §21.4's line
 * (`./subjects.ts` and `./platform-subjects.ts`; #106, #108).
 *
 * **It carries no predicate, and that is what makes sharing it safe.** Every
 * tenancy decision stays in the caller's own map of lookups: the tenant
 * resolver narrows by `tenantOwned` and `actorScoped`, the platform one by
 * `isNull(municipality_id)`, and this file imports neither drizzle nor the
 * schema and so could not express either (§61, CODING_STANDARDS 1.2;
 * `tests/unit/tenant-repository-contract.test.ts` is what holds it to that).
 * The `Context` type parameter is fixed by each caller's map, so neither
 * resolver can be handed the other's context even though both go through here.
 *
 * What it *is* is the cost model, written once: **one query per entity type
 * present on the page**, never one per row. A page of a hundred mixed entries
 * costs at most the number of distinct types it holds — the same reason #103
 * resolves the actor inside the statement that produced the rows.
 */

/**
 * How one entity type's ids become names, against whatever context the caller's
 * resolver requires.
 */
export type AuditSubjectLookup<Context> = (
  context: Context,
  db: SchemaDatabase,
  ids: readonly string[],
) => Promise<readonly { readonly id: string; readonly name: string }[]>;

/**
 * A map from entity type to its lookup, total over `AUDIT_ENTITY_TYPES` so that
 * a thirteenth type is a compile error at each caller rather than a page of bare
 * uuids. `null` is a type with no name to resolve — each map says why, one
 * entry at a time.
 */
export type AuditSubjectLookups<Context> = Readonly<
  Record<AuditEntityType, AuditSubjectLookup<Context> | null>
>;

/**
 * Every name the caller's lookups can put to the page's entries, **keyed by the
 * entry** rather than by the row it names.
 *
 * By the entry because that is what the caller holds: a route serialising a
 * page has an `AuditEntry` in hand and no reason to know that the key is a
 * pair, or that an entry with no `entity_id` has nothing to look up. Two
 * entries about one barangay cost two map slots and one query row, which is the
 * right trade for a lookup nobody can spell wrong.
 *
 * An entry with no name is **absent** rather than null. Several different facts
 * arrive at that one outcome — the row is gone, the id names something this
 * context cannot reach, the type has no name to look up at all — and the reader
 * is told the same thing about all of them, because it *is* the same thing:
 * this context cannot name it (§15, §79, CODING_STANDARDS 7.2).
 */
export async function resolveSubjectNames<Context>(
  context: Context,
  db: SchemaDatabase,
  entries: readonly AuditEntry[],
  lookups: AuditSubjectLookups<Context>,
): Promise<ReadonlyMap<string, string>> {
  const lookupFor = (entityType: string): AuditSubjectLookup<Context> | null => {
    // `entity_type` is a text column, so a row written by a newer deployment
    // can name something this build has never heard of. That is not corruption
    // and must not be a failed read — it simply has no name here.
    const known = auditEntityTypeOf(entityType);

    return known === null ? null : lookups[known];
  };

  /*
    Grouped before anything is queried, which is the whole performance story:
    the page is walked once in memory and the database is asked once per
    distinct entity type, never once per row.
  */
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
