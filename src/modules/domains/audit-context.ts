import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { SCHEDULED_JOB_ACTOR_ROLE, type AuditRequestContext } from "@/modules/audit";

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

/**
 * The context #140's scheduled sweep acts on one municipality's domain with —
 * a `ScopedRequestContext` with **no actor behind it** (§46, §84, ADR-0002).
 *
 * **This is the tree's first actor-less caller, so the choice is commented
 * rather than inherited.** Everything the module's operations need is a real
 * fact the job actually holds, and everything it does not hold is null or
 * empty rather than invented:
 *
 * - `municipalityId` is the tenant of the row being acted on, read off that
 *   row. It is the one field the repositories' predicates are built from
 *   (CODING_STANDARDS 1.2), and a sweep that runs across tenants therefore
 *   builds one of these **per domain** rather than one for the run — a single
 *   context reused across municipalities would be a tenant predicate that
 *   named the wrong tenant, which is the failure `TenantRequestContext` exists
 *   to make impossible.
 * - `actorId` is `null`, which `audit_logs.actor_id` has always allowed for
 *   exactly this, and `actorRole` is `SCHEDULED_JOB_ACTOR_ROLE`. §46 asks for
 *   the actor and the capacity; the honest answer to the first is "nobody", and
 *   attributing the platform's own timer to whoever last pressed "check again"
 *   would put a name on a decision they did not make.
 * - `correlationId` is the cron invocation's own, read from the request by the
 *   route and passed in — the proxy's id and never one minted here (§86,
 *   CODING_STANDARDS 2.2), exactly as the Clerk webhook passes its own in. One
 *   id for the whole run is what makes every audit row the run writes, across
 *   every tenant it touched, readable together with the log lines beside them.
 * - `ipAddress` and `userAgent` are absent, which `AuditRequestContext` already
 *   allows in as many words — "a background job has no client behind it".
 * - `scope` is municipality-wide because a hostname is where the whole tenant
 *   is served and `municipality_domains` carries no `barangay_id`; it is the
 *   same scope `requireDomainVerifier` narrows a human caller to.
 * - `permissions` is empty and `organizationId` null. Nothing on this path
 *   consults either — the job calls the module's operations directly and never
 *   a route's authorizer — and an empty list is what a context that was granted
 *   nothing should carry. A non-empty one would be this file asserting an
 *   authorization no Clerk token ever issued.
 * - `clerkUserId` is the empty string, and it is the one field with no honest
 *   value: `RequestContext` types it non-nullable because every *request* has a
 *   signed-in user, and a scheduled run has none. Nothing on the domain
 *   lifecycle path reads it — the repositories read `municipalityId`,
 *   `domainAuditContext` above reads the other five — so the empty string is
 *   inert rather than a fallback something might act on. It is deliberately not
 *   a plausible-looking `user_...`: a value that parsed as an id is one a later
 *   caller could be tempted to look up.
 *
 * Built here beside `domainAuditContext` because the two are the same question
 * asked of a run rather than of a request, and because it is `domainAuditContext`
 * that this is then passed through — so the actor-less row and every
 * actor-bearing row in the same trail are written by one code path (§46).
 */
export function scheduledRecheckContext(
  municipalityId: string,
  correlationId: string,
): ScopedRequestContext {
  return {
    municipalityId,
    clerkUserId: "",
    organizationId: null,
    actorId: null,
    actorRole: SCHEDULED_JOB_ACTOR_ROLE,
    permissions: [],
    scope: { kind: "MUNICIPALITY" },
    correlationId,
    ipAddress: null,
    userAgent: null,
  };
}
