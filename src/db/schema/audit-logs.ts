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
     * The barangay scope of the event (§46). Nothing populates it until
     * Phase 5 brings the `barangays` table, so there is no foreign key and no
     * index yet: §83 asks for one on `barangay_id`, and it earns its write cost
     * when the column stops being uniformly null.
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
  ],
);

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
