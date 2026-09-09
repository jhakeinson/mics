import type { PlatformContext } from "@/lib/api/platform-route";
// The narrow file and not the module's barrel: `@/modules/auth` re-exports
// session resolution, which pulls in the database client, and this file is
// reachable from `@/modules/audit` — whose contract is unit-tested without an
// environment (CODING_STANDARDS 8.1). `SUPER_ADMIN_ROLE` is a constant either
// way.
import { SUPER_ADMIN_ROLE } from "@/modules/auth/super-admin";

import type { AuditRequestContext } from "./context";

/**
 * The audit context for a platform-scoped write (PRD §46, §21.4).
 *
 * Here rather than in one module because two of them now make platform-scoped
 * writes — the municipality register (§57) and §36's flag administration — and
 * a second copy would be the copy whose `actorRole` drifted. `PlatformContext`
 * is the argument, so only a caller that has passed `platformRoute`'s §21.4
 * check can build one.
 *
 * `actorRole` is the role the actor held at the time (§46), which for a
 * platform-scoped write is §21.1's one platform role: `platformRoute` refused
 * everyone else before this ran. It is a snapshot and never a lookup, so a
 * later change to the actor's metadata cannot rewrite what an old row says.
 */
export function platformAuditContext(
  context: PlatformContext,
  /**
   * The tenant the event happened *to*, when there is one.
   *
   * Null by default because a platform-scoped write usually belongs to no
   * tenant — creating a municipality, changing a global feature flag — which
   * is what `audit_logs.municipality_id` being nullable is for. A municipality
   * override of a flag is the exception §37's own example shows: the change is
   * about San Roque, and a trail read per tenant has to find it.
   *
   * It is the *entity's* municipality and never the actor's: a platform
   * request resolves to no tenant at all (§20.2), so there is no actor tenant
   * this could be confused with.
   */
  municipalityId: string | null = null,
): AuditRequestContext {
  return {
    municipalityId,
    actorId: context.actorId,
    actorRole: SUPER_ADMIN_ROLE,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}
