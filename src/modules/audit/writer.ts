import type { SchemaDatabase } from "@/db/client";
import { type AuditLog, auditLogs } from "@/db/schema";

import type { AuditRequestContext } from "./context";
import type { AuditDiff } from "./diff";

/**
 * The one way an audit row is written (PRD §46). The module exports no update
 * and no delete, because CODING_STANDARDS 4.6 makes the trail append-only
 * through application code — a correction is a further event, never an edit to
 * the row that recorded the mistake.
 */

export type AuditEvent = {
  /** The table the event happened to, in the PRD's vocabulary: `resident`. */
  entityType: string;
  /**
   * Null for an event with no single row behind it — a bulk import, a report
   * export (§64).
   */
  entityId?: string | null;
  /** §37's event names: `resident.created`, `feature_flag.updated`. */
  action: string;
  /**
   * `buildAuditDiff`'s output, passed straight through. Null — the diff of an
   * unchanged record — still writes a row: that an actor invoked the mutation
   * is itself the auditable fact.
   */
  diff?: AuditDiff | null;
  /**
   * The barangay the event happened in (§46), when the entity has one. It is
   * the entity's scope rather than the actor's, which is why it belongs to the
   * event and not to the context.
   */
  barangayId?: string | null;
};

/**
 * Appends one audit event.
 *
 * `db` is a parameter rather than the module-level client so the caller can
 * pass the transaction handle its mutation is already inside: §84 and
 * CODING_STANDARDS 4.2 require the row and the mutation it describes to commit
 * or roll back together.
 */
export async function writeAuditLog(
  context: AuditRequestContext,
  db: SchemaDatabase,
  event: AuditEvent,
): Promise<AuditLog> {
  const [row] = await db
    .insert(auditLogs)
    .values({
      municipalityId: context.municipalityId,
      barangayId: event.barangayId ?? null,
      actorId: context.actorId,
      actorRole: context.actorRole,
      entityType: event.entityType,
      entityId: event.entityId ?? null,
      action: event.action,
      previousValues: event.diff?.previousValues ?? null,
      newValues: event.diff?.newValues ?? null,
      changedFields: event.diff?.changedFields ?? null,
      correlationId: context.correlationId,
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    })
    .returning();

  // A returning insert of one row returns one row; the non-null assertion is
  // narrowing the array type, not an assumption about the database.
  return row!;
}
