import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/**
 * The append-only record of every important mutation (PRD §46). A row is
 * written in the same transaction as the mutation it describes (§84,
 * CODING_STANDARDS 4.2), and application code never updates or deletes one
 * (4.6).
 *
 * Append-only **in the database as well as in the code**, which drizzle cannot
 * express and this file therefore cannot show:
 * `0018_audit_logs_append_only.sql` revokes `UPDATE` and `DELETE` on the table
 * and adds a statement-level trigger that raises `insufficient_privilege`
 * behind the revocation — the revocation binds an ordinary owner and a
 * superuser bypasses it, and the local and CI databases both run as one.
 * `TRUNCATE` is deliberately covered by neither, because refusing it would
 * cost the integration suite the teardown it resets with; no application path
 * carries one, and the source scan is what keeps it that way. That migration's
 * comment is the honest account of the whole of it.
 *
 * `action` and `actorRole` are text rather than enums on purpose. §37's event
 * names grow with every phase and the role set is Clerk's (§16.4), so an enum
 * here would mean a migration each time either changes — and an audit row must
 * record the role the actor *held at the time*, which a foreign key to a
 * mutable role could not preserve.
 */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    /**
     * Null for a platform-level event — creating a municipality, or changing a
     * global feature flag (§37) — which belongs to no tenant.
     */
    municipalityId: uuid("municipality_id")
      // `restrict`, unlike the tenant's domains and branding: the audit trail
      // has to outlive attempts to remove what it describes (§46).
      .references(() => municipalities.id, { onDelete: "restrict" }),
    /**
     * The barangay scope of the event (§46), null for an event that belongs to
     * the municipality and to no unit within it.
     *
     * Still no foreign key, and that is the same decision the `restrict` above
     * makes from the other side: the trail has to outlive what it describes,
     * and a reference would tie an append-only row to a table Phase 5 lets an
     * administrator reorganize. The **index** §83 asks for arrived with #107 —
     * see `audit_logs_municipality_barangay_idx` below for what changed to earn
     * it.
     */
    barangayId: uuid("barangay_id"),

    /**
     * The mirrored application user (§16.2), null for an event the system
     * performed with no user behind it. A Clerk id is not a UUID, so a webhook
     * that has no mirror row to point at records the Clerk id in `newValues`
     * rather than here.
     */
    actorId: uuid("actor_id"),
    actorRole: text("actor_role"),

    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id"),
    action: text("action").notNull(),

    /** Changed keys only, not the whole row: §46 asks for a diff, not a copy. */
    previousValues: jsonb("previous_values"),
    newValues: jsonb("new_values"),
    changedFields: text("changed_fields").array(),

    /** Ties an event to the request's log lines (§86, CODING_STANDARDS 7.3). */
    correlationId: text("correlation_id"),
    /**
     * Text, not `inet`: behind a proxy the client address arrives as an
     * `X-Forwarded-For` list, and an audit row records what was observed
     * rather than rejecting it.
     */
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // §83's `municipality_id`, as a composite with `created_at`: the tenant
    // predicate is on every audit query (CODING_STANDARDS 1.2) and the audit
    // trail's default view is this tenant's events newest first, so a
    // single-column index would only be a prefix of this one.
    index("audit_logs_municipality_id_created_at_idx").on(
      table.municipalityId,
      table.createdAt,
    ),
    /**
     * "What happened to this record?" — §46's per-entity history, as §83 asks
     * for it (#105).
     *
     * **`municipality_id` first, which is the whole of the change from the
     * `(entity_type, entity_id)` index this replaces.** Every read of this
     * table carries the tenant predicate and may not be written without one
     * (§61, CODING_STANDARDS 1.2), so the old index was a *suffix* of every
     * query that exists rather than a prefix of any: PostgreSQL reached the
     * record's entries through it and then re-checked `municipality_id` as a
     * `Filter` on the heap. Leading with the tenant makes the whole predicate
     * one index condition.
     *
     * **`created_at` and `id` are the ordering, not the lookup, and they are
     * what the old index cost most.** The three columns before them are
     * equality predicates, so the remaining two are the index's sort within
     * one record's history — which is exactly the `order by created_at desc,
     * id desc` the reader pages by. Without them the plan carries a `Sort`
     * node: the record's whole trail materialised to answer for twenty of it,
     * which is the cost that grows with the record's age rather than with the
     * page. Ascending columns rather than descending ones because both legs
     * point the same way and PostgreSQL reads the index backwards for that
     * with no sort at all. (`duplicate_candidates_pending_queue_idx` had to
     * spell `.desc().nullsFirst()` because its two legs disagree; this one
     * does not.) `id` is there because it is the tiebreak the query carries —
     * UUID v7 orders by mint time (ADR-0003) and two rows written in one
     * transaction share a `created_at`, so a page boundary between them would
     * repeat or drop one — and an index one column short of the order is an
     * index the planner has to sort on top of.
     *
     * **The old index is dropped rather than kept beside this one.** It can
     * only be *preferred* by a query with no `municipality_id` predicate,
     * which is a query CODING_STANDARDS 1.2 forbids and none exists; for every
     * query that is permitted, this index answers the same lookup and the
     * order with it. Keeping it would be a write on every row of an
     * append-only table for a plan that must never be produced. A
     * platform-level event is covered here too: its `municipality_id` is null,
     * which is an ordinary indexable btree value.
     *
     * `tests/scale/audit-history-scale.test.ts` is the evidence rather than
     * this comment: it reads the plan of the repository's own statements over
     * a trail of a hundred thousand entries and names this index, and asserts
     * the absence of the `Sort`.
     */
    index("audit_logs_municipality_entity_idx").on(
      table.municipalityId,
      table.entityType,
      table.entityId,
      table.createdAt,
      table.id,
    ),
    /**
     * "What has this person been doing?" — §46's actor filter (#107).
     *
     * The same shape as the entity index above and for the same three reasons,
     * which are worth stating once here and referred to by the two below it:
     * `municipality_id` leads because CODING_STANDARDS 1.2 puts the tenant
     * predicate on every read of this table, so a bare `(actor_id)` index
     * would be a suffix of every query that exists rather than a prefix of
     * any; `created_at` and `id` close it because they are the trail's one
     * order (newest first, tiebroken by a UUID v7 that sorts by mint time,
     * ADR-0003), and an index one column short of the order is an index the
     * planner has to sort on top of.
     *
     * **It serves both halves of the actor filter**, which is what makes it
     * the whole of #107's "actor filters are served by indexes rather than by
     * scanning the tenant's trail". Filtering by a resolved user is
     * `actor_id = <uuid>`, an equality on the second leg. Filtering by a bare
     * role — the actor-less entries, matched by the role they recorded — is
     * `actor_id is null`, which is an ordinary indexable btree condition on
     * the same leg and fixes the same prefix; `actor_role` is then a filter
     * over that range rather than a scan of the tenant's trail, and the
     * null-actor range is the small one (§46's pre-Phase-5 rows and Phase 3's
     * branding entries).
     *
     * `actor_role` is deliberately **not** a column of this index. Putting it
     * between `actor_id` and `created_at` would order a chosen actor's entries
     * by their role before their time and put the `Sort` back for the common
     * case, to save a heap filter on the rare one. The role branch gets its own
     * index instead — see below.
     */
    index("audit_logs_municipality_actor_idx").on(
      table.municipalityId,
      table.actorId,
      table.createdAt,
      table.id,
    ),
    /**
     * The **other** half of the actor filter: §46's entries nobody can be
     * named for, by the capacity they recorded (ticket 107).
     *
     * **Partial, and the `where` is the filter's own predicate.** The role
     * branch is `actor_id is null and actor_role = …`, so the null test is not
     * a column this index has to carry — it is the set this index is *over*.
     * That is what makes carrying `actor_role` affordable here and not on the
     * index above: between `actor_id` and `created_at` it would sort a chosen
     * person's entries by role before time, while here `actor_id` is fixed by
     * the partial predicate and `actor_role` is the equality, so `created_at,
     * id` is still the order the reader pages by and the plan carries no
     * `Sort`.
     *
     * **It is the size of the population it serves, and that population is
     * closed.** Every writer since Phase 5 records an actor, so the rows this
     * index covers are §46's historical ones — Phase 3's `branding.updated`
     * entries and everything written before the users mirror existed — plus
     * whatever an unattended job writes later (§37). It therefore costs a write
     * on almost nothing while the trail grows, which is the trade a partial
     * index exists to make, and it is the same shape
     * `residents_municipality_id_barangay_id_in_circulation_idx` takes over
     * §47's circulating records.
     *
     * **Why it is needed at all**, since the index above already answers
     * `actor_id is null`: `actor_role` is not in it, so every entry the null
     * range found needed a heap visit to test the role — which PostgreSQL
     * priced above reading the table, and answered the filter's *count* with a
     * parallel sequential scan of every tenant's rows. That plan is in
     * `tests/scale/audit-filter-scale.test.ts`'s history and is what this index
     * removes; `listAuditActors`' second statement is served by it too.
     */
    index("audit_logs_unattributed_actor_idx")
      .on(table.municipalityId, table.actorRole, table.createdAt, table.id)
      .where(sql`${table.actorId} is null`),
    /**
     * "Show me every archival" — §46's action filter (#107), and the index
     * §52's equivalent question has over the registry.
     *
     * The shape and its reasons are the actor index's. `action` is `text`
     * rather than an enum (see the note at the top of this file), so the
     * equality is on a string the writers agree on rather than on an
     * enumerated value — which changes nothing about the index and everything
     * about why `AUDIT_ACTIONS` in `@/modules/audit/contract` is a closed tuple
     * the filter is built from.
     *
     * **No composite with `entity_type`, and the omission is deliberate.**
     * §37's names are `<subject>.<verb>`, so an action already determines its
     * entity type in every case but `user.invited`
     * (`AUDIT_ACTION_PRESENTATIONS` carries the mapping) — a reader who has
     * chosen an action has all but chosen the type with it, and the two
     * filters combined narrow to what the more selective of them already
     * finds. The entity type on its own is served by
     * `audit_logs_municipality_entity_idx`'s leading pair.
     */
    index("audit_logs_municipality_action_idx").on(
      table.municipalityId,
      table.action,
      table.createdAt,
      table.id,
    ),
    /**
     * §83's index on `barangay_id`, which #107 is what finally earns it.
     *
     * The column's comment used to say it would earn its write cost "when the
     * column stops being uniformly null", and it has: seven writers populate
     * it now that Phase 5's barangays exist — §45's registration, §49's edit,
     * §47's archival and restoration, §51's barangay administration, §56's
     * user assignment and moves, and §44's duplicate review and merge — so the
     * column is populated on the majority of a working municipality's trail.
     *
     * **It serves two questions and not one**, which is the argument for
     * spending a write on an append-only table. The first is #107's filter: a
     * municipality-wide reader narrowing to one unit. The second is older and
     * costs more — a **barangay-scoped** reader's whole trail. `actorScoped`
     * adds `barangay_id = <theirs>` to every read they make (§22.1, §61), and
     * `listAuditLogs`' own comment records that until now no index covered it:
     * their page and the count beside it were the tenant's entries filtered
     * row by row. Leading with the tenant and following with the barangay
     * makes both one index condition, and `created_at, id` keeps their order
     * off the sort node.
     *
     * A null `barangay_id` — the municipality-level event — is an ordinary
     * indexable btree value, so this covers it too rather than excluding it.
     */
    index("audit_logs_municipality_barangay_idx").on(
      table.municipalityId,
      table.barangayId,
      table.createdAt,
      table.id,
    ),
  ],
);

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
