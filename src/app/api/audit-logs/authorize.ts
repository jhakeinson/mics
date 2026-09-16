import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";

/**
 * What both audit-trail routes require of a caller, in §62's and §33's order,
 * so the two cannot drift into requiring different things of the same records.
 *
 * Three checks, and no fourth. CODING_STANDARDS 1.3's pairing is the whole of
 * it: the request must name a tenant, the actor must hold the permission —
 * *may they read audit events at all* — and they must have a scope — *which
 * ones*. The scope is not applied here; it travels on the returned context and
 * the repository turns it into a predicate (§61, CODING_STANDARDS 1.2).
 *
 * **No capability check, and that is the decision rather than an omission.**
 * Phase 4 gated this on `advanced_reports`; #102 took the gate off, because
 * §46's trail is accountability and not an optional depth of reporting.
 * ADR-0023 argues it and is not restated here. What the reader of this file
 * needs is that there is no flag to look for, and that
 * `tests/unit/audit-trail-is-ungated.test.ts` fails if one comes back.
 *
 * Synchronous, as every other ungated authorizer here is
 * (`../branding/authorize.ts`, `../users/authorize.ts`): the gate was the only
 * thing it awaited. Both routes call it before they parse anything, which is
 * what keeps the refusal on every path into the trail rather than on the one
 * somebody remembered.
 */
export function requireAuditReader(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:audit:read");

  return requireScope(tenant);
}

/**
 * What §54's export of the trail requires of a caller: §46's read **and**
 * §21.3's `org:report:export` (PRD §21.3, §46, §54, §64; #133).
 *
 * **Both permissions, composed rather than restated.** `requireAuditReader`
 * above is the whole of what reading the trail requires and is not spelled
 * again here, so an export can never become a wider road to §46's entries than
 * the viewer is — a rule added to the read is a rule the export gains on the
 * day it lands. `requireResidentHistoryReader` in `../residents/authorize.ts`
 * is the house precedent for exactly this shape.
 *
 * `org:report:export` is checked **first**, before the read's own three, so
 * the refusal a barangay administrator meets names the thing they actually
 * lack: §21.3 grants them `org:audit:read` and withholds the export grant, and
 * they are the reader this pairing exists to separate out
 * (`src/lib/authorization/role-matrix.ts`).
 *
 * ## No capability, and that is the decision rather than an omission
 *
 * §46's trail is ungated — #102 took `advanced_reports` off it because
 * accountability is not an optional depth of reporting (ADR-0023), and
 * `tests/unit/audit-trail-is-ungated.test.ts` fails if a gate comes back. A
 * file *of* that trail cannot be gated on something the trail is not: gating
 * here would make a municipality able to read every entry on screen and unable
 * to take the same entries out, for no reason a reader could be told. So this
 * is synchronous, like the read it composes, and there is no flag to look for.
 *
 * It is deliberately **not** `requireResidentExporter`'s shape either. That one
 * gates on `resident_registry`, because §54's file of the register is §50's
 * list written to a file and a municipality without the registry has no rows
 * to put in one. §46's trail has no such capability behind it, and borrowing
 * the registry's would tie the export of *staff, settings and branding* events
 * to whether the register exists.
 *
 * ## A MICS-deactivated actor is already refused, and not by a check here
 *
 * `resolveSession` reads `users.status` before the hostname resolves and
 * checks the membership serving the request again — for every route built on
 * `apiRoute`, this one included (`src/modules/auth/account-status.ts`, which
 * argues that a *parallel* check reading a different source is precisely what
 * CODING_STANDARDS 1.8 forbids). So there is deliberately no second
 * `users.status` read here; what #133 adds for that requirement is the test
 * (`tests/integration/audit-trail-export.test.ts`).
 *
 * ## The platform trail is not exportable through this or anything else
 *
 * §21.4's trail spans every tenant and is a different category of data
 * release. There is no exporter for it, no route under
 * `src/app/api/platform/audit` that could answer one, and this function cannot
 * serve as one: `requireTenant` inside `requireAuditReader` refuses a platform
 * context outright, because a platform request names no municipality (§20.2,
 * CODING_STANDARDS 1.1). `tests/unit/platform-audit-has-no-export.test.ts`
 * pins that the surface stays absent.
 */
export function requireAuditExporter(context: RequestContext): ScopedRequestContext {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:export");

  return requireAuditReader(context);
}

/**
 * The export's pairing as a question rather than a refusal, for the viewer
 * that decides whether to offer the control (§63, §54; #133).
 *
 * Both grants and the scope, so the screen cannot offer a download the route
 * refuses nor withhold one it would serve (CODING_STANDARDS 1.3) — a control
 * shown to somebody holding `org:report:export` with no scope assigned yet
 * (§56.1) would be a file the route refuses.
 *
 * **Hiding the control is a courtesy; the route is the enforcement.** A reader
 * without the grant who types the address is refused by the function above,
 * with nothing written and no entry disclosed (CODING_STANDARDS 1.6). The
 * reason to hide it anyway is that an *Export CSV* button which always answers
 * 403 teaches a barangay administrator that the trail is broken.
 */
export function mayExportAuditTrail(context: RequestContext): boolean {
  return hasPermission(context, "org:report:export") && mayReadAuditHistory(context);
}

/**
 * The same pairing as a question rather than a refusal, for the caller that
 * has a second answer to give.
 *
 * `/reports` renders something else for an actor who may not read the trail,
 * and it must not decide that from its own copy of the rule: a page that
 * checked the permission but forgot the scope would offer a form whose every
 * read the endpoint refuses (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair
 * lives here beside the refusal it mirrors, and the two cannot drift.
 *
 * Still not a substitute for `requireAuditReader`, and the reason changed with
 * #102 rather than going away. It used to be that this answered only *may they
 * read the trail* while the authorizer also asked whether the capability was
 * there; now the authorizer has no capability to ask about, and the second
 * question belongs to the caller: `/reports` asks this *and*
 * `availableFeature(ADVANCED_REPORTS_FLAG)`, because whether that page exists
 * for this municipality is the gate's question and a different one from whether
 * this actor may read what it would render (§33, ADR-0013). Hiding on the
 * strength of either is a UX decision — the route handler is the enforcement
 * (CODING_STANDARDS 1.6).
 */
export function mayReadAuditHistory(context: RequestContext): boolean {
  return hasPermission(context, "org:audit:read") && context.scope !== null;
}
