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
    // "What happened to this record?" — §46's per-entity history.
    index("audit_logs_entity_idx").on(table.entityType, table.entityId),
  ],
);

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
