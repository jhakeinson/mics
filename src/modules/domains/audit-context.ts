import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import type { AuditRequestContext } from "@/modules/audit";

/**
 * The actor and request behind a tenant-scoped write to a domain row, in the
 * shape `writeAuditLog` wants (§46, §84).
 *
 * One function rather than the copy each of `./registration.ts`,
 * `./verification.ts` and `./activation.ts` grew as this phase was built a
 * ticket at a time. They were byte-identical, which is the reason to gather
 * them: §46 says an entry names the actor and the role they held *at the time*,
 * so the day a field is added to that record — a session id, a reason — three
 * copies is three chances for one of them to be missed and for a municipality's
 * trail to disagree with itself about who did what.
 *
 * `./assignment.ts` keeps its own and is **not** a fourth copy of this: a
 * platform subdomain is assigned by §21.1's platform role over a
 * `PlatformContext`, which carries no municipality of its own and no tenant
 * role, so it takes the municipality as a second argument and writes
 * `SUPER_ADMIN_ROLE`. Folding the two together would mean a parameter that says
 * which kind of actor this is, which is the distinction the two context types
 * already make at the type level.
 */
export function domainAuditContext(context: ScopedRequestContext): AuditRequestContext {
  return {
    municipalityId: context.municipalityId,
    actorId: context.actorId,
    actorRole: context.actorRole,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}
