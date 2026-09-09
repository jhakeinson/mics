import { desc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs } from "@/db/schema";
import { actorScoped } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * Reading the tenant's audit trail (PRD §46).
 *
 * The first tenant-scoped repository, and the shape the rest follow. Two rules
 * are structural here rather than remembered:
 *
 * 1. Every function takes a `ScopedRequestContext` first, so one called without
 *    a tenant, or with an actor who has no scope, fails to compile (ADR-0002)
 *    — and the tenant it filters by is the hostname-resolved one, never an id
 *    the caller passed (§14, CODING_STANDARDS 1.1).
 * 2. The predicate is applied *here*, through `actorScoped`, so a caller
 *    cannot forget it (§61, CODING_STANDARDS 1.2, 1.3). There is no exported
 *    query that omits it and no parameter that widens it.
 *
 * A row belonging to another municipality is therefore not refused — it is
 * simply not in the result, exactly as an id that names no row is not. The two
 * are indistinguishable to the caller because they are the same answer
 * (§15, §79, CODING_STANDARDS 7.2).
 *
 * Still no update and no delete: the trail is append-only through application
 * code (CODING_STANDARDS 4.6), and adding a reader does not change that.
 */

/**
 * One audit event, as this phase reports it.
 *
 * `previousValues` and `newValues` are deliberately not projected. §46's diff
 * of a resident *is* resident data (§73), and how it is shown belongs to
 * Phase 8's history view; the columns are written and none of this phase's
 * callers has a reason to read them.
 */
export type AuditEntry = {
  id: string;
  entityType: string;
  entityId: string | null;
  action: string;
  actorId: string | null;
  actorRole: string | null;
  barangayId: string | null;
  correlationId: string | null;
  createdAt: Date;
};

const ENTRY_COLUMNS = {
  id: auditLogs.id,
  entityType: auditLogs.entityType,
  entityId: auditLogs.entityId,
  action: auditLogs.action,
  actorId: auditLogs.actorId,
  actorRole: auditLogs.actorRole,
  barangayId: auditLogs.barangayId,
  correlationId: auditLogs.correlationId,
  createdAt: auditLogs.createdAt,
};

export const DEFAULT_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page. The window is applied in the database rather than
 * by slicing rows in memory (CODING_STANDARDS 4.7): the discarded rows would
 * be rows the caller may not be entitled to hold.
 */
export const MAX_PAGE_SIZE = 100;

export type AuditLogPage = {
  limit: number;
  offset: number;
};

/**
 * The tenant's own audit events, newest first — the order
 * `audit_logs_municipality_id_created_at_idx` exists for (§83).
 *
 * The tiebreak is the id, which is UUID v7 and so orders by mint time
 * (ADR-0003): two rows written in the same transaction share a timestamp, and
 * a page boundary that fell between them would otherwise repeat or drop one.
 */
export async function listAuditLogs(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  page: AuditLogPage,
): Promise<AuditEntry[]> {
  return db
    .select(ENTRY_COLUMNS)
    .from(auditLogs)
    .where(actorScoped(context, auditLogs))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    // Re-applied rather than trusted from the boundary, which is the one place
    // this deviates from CODING_STANDARDS 2.4: the ceiling is §82's property of
    // the query, not of the request, and a caller with no request behind it —
    // a report job, a later module — has no zod schema between it and here.
    .limit(Math.min(page.limit, MAX_PAGE_SIZE))
    .offset(page.offset);
}

/**
 * One of the tenant's audit events, or nothing.
 *
 * `null` covers both "no such row" and "a row, but another municipality's",
 * and the caller is given no way to tell them apart: the predicate is part of
 * the lookup, so the second case never returns a row to be refused afterwards
 * (§79).
 */
export async function findAuditLog(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<AuditEntry | null> {
  const [entry] = await db
    .select(ENTRY_COLUMNS)
    .from(auditLogs)
    .where(actorScoped(context, auditLogs, eq(auditLogs.id, id)))
    .limit(1);

  return entry ?? null;
}
