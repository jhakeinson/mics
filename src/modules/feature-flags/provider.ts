import {
  ErrorCode,
  StandardResolutionReasons,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/server-sdk";

import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { municipalityIdOf, roleOf } from "@/lib/feature-flags/evaluation-context";
import { isFeatureFlagKey } from "@/lib/feature-flags/registry";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import {
  currentFeatureFlagEvaluationScope,
  scopedFeatureFlagRows,
} from "./evaluation-scope";
import type { FeatureFlagRecord } from "./repository";
import { resolveFeatureFlag, type ResolvedFeatureFlag } from "./resolution";

/**
 * The MICS OpenFeature provider (PRD §23): the one thing that turns
 * `feature_flags` rows into an evaluation, and the only reason the rest of the
 * application never has to know the table exists (§68,
 * CODING_STANDARDS 5.1).
 *
 * It answers `false` — the safe default — for everything it cannot resolve
 * with confidence, and there are four such cases (§35):
 *
 *  * a key the registry does not declare, so a typo cannot activate anything;
 *  * an evaluation outside a request scope, which has no tenant to read for;
 *  * an evaluation context disagreeing with the resolved request about the
 *    municipality or the role, which is the retargeting attempt this ticket is
 *    named for;
 *  * a flag type MICS does not store — §28 stores a boolean and a JSON config
 *    and nothing else.
 *
 * A throw is the fifth, and it is not handled here on purpose: the SDK catches
 * a provider's error and returns the caller's default value with an error
 * code, which is the same safe default by a shorter path. Catching it here as
 * well would swallow the detail §85 wants logged. The source logs it before
 * rethrowing (`./source.ts`), so the detail is kept and the degradation to the
 * safe default stays the SDK's shortest path to it (ADR-0010).
 */

/**
 * Where the rows come from. A function rather than the repository directly, so
 * the provider can be unit-tested against a handful of rows — and so §34's cache
 * slots in here rather than inside the resolution.
 *
 * It takes the resolved `TenantRequestContext`, not a municipality id: the
 * predicate the repository applies is built from a context that a request
 * actually resolved to, and nothing else can produce one
 * (CODING_STANDARDS 1.1, 1.2).
 */
export type FeatureFlagSource = (
  context: TenantRequestContext,
  environment: FeatureFlagEnvironment,
) => Promise<readonly FeatureFlagRecord[]>;

export const FEATURE_FLAG_PROVIDER_NAME = "mics-postgres";

/** Why an evaluation could not be resolved, kept for the details it reports. */
type Unresolvable = { readonly errorCode: ErrorCode; readonly errorMessage: string };

function unresolvable<T>(
  defaultValue: T,
  { errorCode, errorMessage }: Unresolvable,
): ResolutionDetails<T> {
  return {
    value: defaultValue,
    reason: StandardResolutionReasons.ERROR,
    errorCode,
    errorMessage,
  };
}

/**
 * §29's layers, reported in OpenFeature's vocabulary. `variant` carries the
 * layer itself, which is what §36's rollout view needs and what makes a
 * surprising evaluation debuggable: "on, and the municipality row said so".
 */
function reasonFor(layer: ResolvedFeatureFlag["layer"]) {
  if (layer === "REGISTRY_DEFAULT") {
    return StandardResolutionReasons.DEFAULT;
  }

  if (layer === "GLOBAL") {
    return StandardResolutionReasons.STATIC;
  }

  return StandardResolutionReasons.TARGETING_MATCH;
}

export class MicsFeatureFlagProvider implements Provider {
  readonly metadata = { name: FEATURE_FLAG_PROVIDER_NAME } as const;

  /**
   * Server only, and the SDK is told so. §31 makes server-side evaluation the
   * authority; the browser receives evaluated values and never the ability to
   * evaluate (§32), so a build that tried to bind this provider in a client
   * SDK is a mistake worth failing on.
   */
  readonly runsOn = "server" as const;

  constructor(private readonly source: FeatureFlagSource) {}

  async resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<boolean>> {
    const resolved = await this.resolve(flagKey, context);

    if ("errorCode" in resolved) {
      return unresolvable(defaultValue, resolved);
    }

    return {
      value: resolved.enabled,
      reason: reasonFor(resolved.layer),
      variant: resolved.layer,
    };
  }

  /**
   * §28's `config`, which is the only object a MICS flag has.
   *
   * A key whose applicable rows carry no configuration resolves to the
   * caller's default rather than to `null`: the feature's own defaults are the
   * feature's to state (CODING_STANDARDS 2.4), and an absent config says
   * nothing about them.
   *
   * The cast is the one place the column's `unknown` becomes the caller's `T`,
   * and it is a claim about a column nothing has validated — which is why the
   * accessor hands the value back as `unknown` and the feature parses it.
   */
  async resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<T>> {
    const resolved = await this.resolve(flagKey, context);

    if ("errorCode" in resolved) {
      return unresolvable(defaultValue, resolved);
    }

    if (resolved.config === null || resolved.config === undefined) {
      return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
    }

    return {
      value: resolved.config as T,
      reason: reasonFor(resolved.layer),
      variant: resolved.layer,
    };
  }

  /**
   * §28 stores `enabled` and a JSON `config`. A string or a number flag is not
   * a MICS flag, so both report the type mismatch and hand back the caller's
   * default — never a value invented to satisfy the signature.
   */
  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
  ): Promise<ResolutionDetails<string>> {
    return Promise.resolve(unresolvable(defaultValue, this.unsupportedType(flagKey, "string")));
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
  ): Promise<ResolutionDetails<number>> {
    return Promise.resolve(unresolvable(defaultValue, this.unsupportedType(flagKey, "number")));
  }

  private unsupportedType(flagKey: string, kind: string): Unresolvable {
    return {
      errorCode: ErrorCode.TYPE_MISMATCH,
      errorMessage: `${flagKey} is stored as a boolean and a JSON config, not as a ${kind} (§28)`,
    };
  }

  /**
   * The resolution both supported types share: prove the tenant, read its
   * applicable rows, apply §29's order.
   *
   * Both targeting values come from the scope — the context the request
   * actually resolved to — and the evaluation context is only *checked*
   * against them. That is the asymmetry the whole ticket rests on: a
   * `municipalityId` or a `role` that reached the evaluation context from
   * anywhere else cannot select rows or pass §27's targeting; it can only fail
   * to match and be refused to the safe default (§14, CODING_STANDARDS 1.1).
   *
   * The role is checked as strictly as the tenant, and deliberately so. Role
   * targeting only ever narrows (ADR-0009), so an asserted role could not
   * activate a capability the municipality has switched off — but it could
   * carry an actor into a rollout their own role is not in, which is the same
   * class of mistake one layer down.
   */
  private async resolve(
    flagKey: string,
    context: EvaluationContext,
  ): Promise<ResolvedFeatureFlag | Unresolvable> {
    if (!isFeatureFlagKey(flagKey)) {
      return {
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: `${flagKey} is not a declared feature flag (§88)`,
      };
    }

    const scope = currentFeatureFlagEvaluationScope();

    if (scope === null) {
      return {
        errorCode: ErrorCode.PROVIDER_NOT_READY,
        errorMessage: "A flag was evaluated outside a resolved request's scope",
      };
    }

    if (municipalityIdOf(context) !== scope.context.municipalityId) {
      return {
        errorCode: ErrorCode.INVALID_CONTEXT,
        errorMessage:
          "The evaluation context names a municipality other than the hostname-resolved tenant",
      };
    }

    if (roleOf(context) !== scope.context.actorRole) {
      return {
        errorCode: ErrorCode.INVALID_CONTEXT,
        errorMessage:
          "The evaluation context names a role other than the reconciled organization's",
      };
    }

    const rows = await scopedFeatureFlagRows(scope, this.source);

    return resolveFeatureFlag(flagKey, rows, scope.context);
  }
}
