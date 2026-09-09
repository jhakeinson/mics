import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

import { evaluateFeatureFlag, type FeatureFlagEvaluation } from "./accessor";

/**
 * The seam a capability is gated on (PRD §29, §33, §63) — two answers to the
 * same question, for the two kinds of caller that ask it.
 *
 * A route handler has no second answer to give, so `requireFeature` refuses.
 * A surface does — it renders something else, or nothing — so
 * `availableFeature` hands back the evaluation or `null`. Both go through the
 * accessor and neither adds a rule of its own: what makes a capability
 * *absent* rather than broken is that the endpoint and the surface reach the
 * same verdict from the same evaluation of the same flag, for the tenant the
 * hostname resolved to.
 *
 * Neither of them authorizes anything, and that is the whole of §33: a flag
 * decides whether a capability exists for a municipality, a permission decides
 * whether this user may invoke it (CODING_STANDARDS 1.5). So there is no
 * parameter here for a permission and nothing in the return value a caller
 * could mistake for one — a gated route still calls `requirePermission`, and
 * `tests/integration/feature-flag-gating.test.ts` proves the flag being on
 * denies an actor who holds the wrong role exactly as before.
 */

/**
 * Refuses unless the capability is available to this request, and hands back
 * §28's configuration when it is.
 *
 * The evaluation is returned rather than a boolean discarded, so a handler
 * that needs the feature's parameters does not evaluate a second time — two
 * evaluations could straddle an administrator's write and run the capability's
 * body with the other configuration's parameters.
 *
 * `FEATURE_DISABLED`, which is a 404 whose message is `NOT_FOUND`'s word for
 * word (`src/lib/errors/codes.ts`): a capability a tenant does not have reads
 * as one that does not exist, so the wording of a refusal cannot be used to
 * map the platform's rollout (§33, CODING_STANDARDS 7.2). The code beside it
 * is what lets the tenant's own client render "not available here" instead of
 * an error — their own municipality's rollout is not another tenant's secret —
 * and which key it was goes to the log alone (§85, §86).
 *
 * Called after the permission check and before the business logic, which is
 * §33's order. An actor who does not hold the permission is refused whether or
 * not the flag is on, so nothing about the rollout reaches them either way.
 */
export async function requireFeature(
  context: TenantRequestContext,
  key: FeatureFlagKey,
): Promise<FeatureFlagEvaluation> {
  const evaluation = await evaluateFeatureFlag(context, key);

  if (!evaluation.enabled) {
    throw new AppError("FEATURE_DISABLED", {
      detail: `The ${key} capability is not enabled for this municipality`,
      logFields: { featureFlag: key, refusalReason: "FEATURE_DISABLED" },
    });
  }

  return evaluation;
}

/**
 * The same verdict for a surface: the evaluation when the capability is
 * available here, `null` when it is not.
 *
 * `null` rather than a boolean beside a separately-fetched config, so a page
 * cannot render a capability's parameters without having established that the
 * capability exists — the shape is what makes "off, with configuration" a
 * state a caller cannot spell.
 *
 * A page that gets `null` omits the surface rather than rendering a disabled
 * one (§63): the endpoints behind it are unavailable, so anything it drew
 * would be something the user is offered and cannot use. Hiding it is a UX
 * decision and never the enforcement — `requireFeature` above is, on the
 * server, independently of what any page decided (CODING_STANDARDS 1.6).
 */
export async function availableFeature(
  context: TenantRequestContext,
  key: FeatureFlagKey,
): Promise<FeatureFlagEvaluation | null> {
  const evaluation = await evaluateFeatureFlag(context, key);

  return evaluation.enabled ? evaluation : null;
}
