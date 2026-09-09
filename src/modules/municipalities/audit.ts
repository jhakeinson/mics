import type { PlatformContext } from "@/lib/api/platform-route";
import type { AuditRequestContext } from "@/modules/audit";
import { SUPER_ADMIN_ROLE } from "@/modules/auth";

/**
 * What every write to the municipality register records itself as (PRD §46),
 * in one place so provisioning, the edit and the archive cannot describe the
 * same entity two ways.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const MUNICIPALITY_ENTITY_TYPE = "municipality";

/**
 * The audit context for a platform-scoped write.
 *
 * `municipalityId` is null because a write to the register belongs to no
 * tenant — the same reason `audit_logs.municipality_id` is nullable — and the
 * municipality it happened to is named by `entityId` instead. `actorRole` is
 * the role the actor held at the time (§46), which for a platform-scoped write
 * is §21.1's one platform role: `platformRoute` refused everyone else before
 * this ran.
 */
export function platformAuditContext(context: PlatformContext): AuditRequestContext {
  return {
    municipalityId: null,
    actorId: context.actorId,
    actorRole: SUPER_ADMIN_ROLE,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}
