import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";

/**
 * A municipality's worth of audit trail, written so the planner has something
 * real to plan against (ticket 105, PRD §82, §83).
 *
 * §83's last line is the reason this exists, as it is for
 * `./registry-population.ts` beside it: "final indexing should be validated
 * with production-like data and PostgreSQL query plans". The audit trail is
 * the table where that matters most and is the easiest to be wrong about,
 * because it is **append-only and unbounded** — every mutation in the
 * municipality's life lands here and nothing ever leaves, so a per-record
 * lookup that scans the tenant's entries is a query that is fast for a year
 * and then is not.
 *
 * **Production-like means spread over many records, not merely numerous.** A
 * hundred thousand entries about one resident would make "read this record's
 * history" and "read the tenant's trail" the same query, and an index that
 * only helped with the second would look like it helped with the first. So the
 * entries below are spread over thousands of entities, and the subject read in
 * the proof holds an ordinary record's worth of them.
 *
 * **Deterministic**, from `md5` over the row number rather than
 * `gen_random_uuid()`: the same seed gives the same trail on every machine, so
 * a plan that changed changed because the query or the schema changed. The ids
 * are therefore *not* UUID v7 and do not ascend with `created_at`, which is
 * harmless here — the index states both legs, and what is being measured is
 * whether the planner takes the order from it.
 *
 * Written in one `INSERT … SELECT generate_series` rather than through
 * `writeAuditLog`: a hundred thousand round trips would take minutes to prove
 * nothing this file is about, and the writer's own correctness is
 * `tests/integration/audit-writer.test.ts`.
 */

/**
 * How many entries the tenant's trail holds — §82's "tens of thousands", at
 * the scale an unbounded table reaches first.
 *
 * A per-entity lookup that has gone to a scan of the tenant's trail is visible
 * at this size and costs a couple of seconds to seed; the same finding at a
 * million rows costs a minute on every run and says the same thing.
 */
export const SCALE_AUDIT_ENTRY_COUNT = 100_000;

/** How many distinct records the trail is spread over. */
export const SCALE_AUDIT_ENTITY_COUNT = 2_000;

export type AuditTrailPopulation = {
  readonly municipalityId: string;
  readonly barangayIds: readonly string[];
  readonly count?: number;
  readonly entities?: number;
  /**
   * The mirror rows the entries are attributed to, cycled over (ticket 107).
   *
   * Empty by default, which is what ticket 105's proof wanted: it measures a
   * per-entity lookup and an `actor_id` would only have been a column nobody
   * read. Ticket 107's filter is over exactly this column, so its proof passes
   * real `users.id`s — real, because the filter resolves a Clerk id through the
   * mirror and an id naming nobody would make the subquery empty and the plan
   * a plan for no rows.
   *
   * **Every `ACTOR_LESS_EVERY`th entry is left null whatever this holds**, and
   * that is deliberate rather than incidental: §46's actor-less entries are a
   * real population — Phase 3's branding rows — and the actor filter's role
   * branch is `actor_id is null and actor_role = …`, so a trail in which every
   * row named somebody would let that branch be proved against nothing.
   */
  readonly actorIds?: readonly string[];
  /**
   * What makes one municipality's entity ids differ from another's.
   *
   * Load-bearing rather than decorative: the proof's whole point is that the
   * tenant predicate *removes* something, and two municipalities whose trails
   * were about the same entity ids would make a query that had stopped
   * applying it return the same rows and produce the same plan.
   */
  readonly seed?: string;
};

/**
 * The same `md5(...)::uuid` PostgreSQL computes, in Node.
 *
 * One function used by both sides rather than two spellings of the hash: the
 * proof has to name the entity it reads the history of, and a subject computed
 * a second way would be a subject with no entries — which reads as a fast
 * query rather than as a broken fixture.
 */
function hashedUuid(value: string): string {
  const hex = createHash("md5").update(value).digest("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/**
 * How often the population leaves `actor_id` null — §46's unattributable
 * entry, at roughly the share a real trail carries from the phases before the
 * users mirror existed.
 */
export const ACTOR_LESS_EVERY = 10;

/**
 * The role every actor-less entry records, which is what the filter's role
 * branch matches on. One role rather than several: the branch is an equality,
 * and a second value would only make the assertion about which of them came
 * back rather than about the plan.
 */
export const ACTOR_LESS_ROLE = "org:municipal_admin";

/** The role an attributed entry records. Deliberately not `ACTOR_LESS_ROLE`,
 * so a role branch that had quietly dropped its `actor_id is null` leg would
 * come back with ten times the rows rather than with the same ones. */
export const ACTOR_ROLE = "org:barangay_employee";

/** The id of one of the entities a population is about, by index. */
export function auditSubjectId(index: number, seed = "tenant"): string {
  return hashedUuid(`${seed}:entity:${index}`);
}

export async function populateAuditTrail(
  db: SchemaDatabase,
  population: AuditTrailPopulation,
): Promise<void> {
  const count = population.count ?? SCALE_AUDIT_ENTRY_COUNT;
  const entities = population.entities ?? SCALE_AUDIT_ENTITY_COUNT;
  const seed = population.seed ?? "tenant";
  const barangays = [...population.barangayIds];
  const actorIds = [...(population.actorIds ?? [])];
  /*
    The actor of entry `i`, or null. A `case` rather than two inserts, so the
    null rows are interleaved with the rest — a trail whose unattributed
    entries were all at one end would be a trail the planner could reach
    through a range the real one does not have.
  */
  const actor =
    actorIds.length === 0
      ? sql`null::uuid`
      : sql`case when i % ${ACTOR_LESS_EVERY} = 0 then null else (${sql.raw(
          `array[${actorIds.map((id) => `'${id}'`).join(",")}]::uuid[]`,
        )})[1 + (i % ${actorIds.length})] end`;
  const actorRole =
    actorIds.length === 0
      ? sql`${ACTOR_ROLE}`
      : sql`case when i % ${ACTOR_LESS_EVERY} = 0 then ${ACTOR_LESS_ROLE} else ${ACTOR_ROLE} end`;

  await db.execute(sql`
    insert into audit_logs (
      id, municipality_id, barangay_id, actor_id, entity_type, entity_id, action,
      actor_role, previous_values, new_values, changed_fields, created_at
    )
    select
      md5(${seed} || ':entry:' || i::text)::uuid,
      ${population.municipalityId}::uuid,
      (${sql.raw(`array[${barangays.map((id) => `'${id}'`).join(",")}]::uuid[]`)})[1 + (i % ${barangays.length})],
      ${actor},
      'resident',
      md5(${seed} || ':entity:' || (i % ${entities})::text)::uuid,
      (array['resident.created','resident.updated','resident.archived','resident.restored'])[1 + (i % 4)],
      ${actorRole},
      jsonb_build_object('dateOfBirth', '1990-01-15'),
      jsonb_build_object('dateOfBirth', '1990-01-16'),
      array['dateOfBirth'],
      timestamptz '2026-01-01 00:00:00+00' + (i * interval '1 second')
    from generate_series(1, ${count}) as i
  `);
}
