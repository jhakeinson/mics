import { OpenFeature, type Client } from "@openfeature/server-sdk";

import { serverEnv } from "@/lib/env";
import { flagEvaluationContext } from "@/lib/feature-flags/evaluation-context";
import {
  FEATURE_FLAGS,
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
} from "@/lib/feature-flags/registry";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import {
  currentFeatureFlagEvaluationScope,
  withFeatureFlagEvaluationScope,
} from "./evaluation-scope";
import { MicsFeatureFlagProvider, type FeatureFlagSource } from "./provider";
import { databaseFeatureFlags } from "./source";

/**
 * The accessor: the one way the application asks whether a capability is
 * available here (PRD §31, §68, CODING_STANDARDS 5.1).
 *
 * Business code calls `evaluateFeatureFlag` and nothing else. It does not
 * query `feature_flags`, it does not hold the OpenFeature client, and it does
 * not build an evaluation context — `tests/unit/feature-flag-boundary.test.ts`
 * pins that, because the storage is an implementation detail §24 intends to be
 * able to replace with LaunchDarkly or Flagsmith without touching a call site.
 */

/**
 * The domain the MICS provider is bound to.
 *
 * A named domain rather than the default provider, so a later ticket that
 * binds a second provider — an external one for a subset of keys (§24) —
 * changes a binding rather than fighting over one global slot, and so a stray
 * `OpenFeature.getClient()` elsewhere in the process cannot silently borrow
 * this one.
 */
export const FEATURE_FLAG_DOMAIN = "mics";

/**
 * The value handed to the SDK as the default, and therefore §35's failsafe:
 * what comes back for an unknown key, for a provider that threw, and for a
 * store that is unreachable.
 *
 * The registry's own default for a declared key, which is `false` for all of
 * them (CODING_STANDARDS 5.2). The lookup is guarded even though the parameter
 * is typed, because the type is only as good as the call site: a key read from
 * a stale row or an older client reaches here as a string.
 *
 * An undeclared key falls back to `false` outright and not to
 * `FEATURE_FLAG_FAILSAFE_DEFAULT`, which a deployment may set either way. §35's
 * "a typo cannot activate a capability" has to be a property of the platform
 * rather than of one deployment's configuration — and there is nothing an
 * operator could know about a key nobody declared that would make `true` the
 * right answer for it.
 */
function safeDefault(key: FeatureFlagKey): boolean {
  return FEATURE_FLAGS[key]?.defaultEnabled ?? false;
}

let client: Client | undefined;

/**
 * Registers the provider, once for the server runtime (§31).
 *
 * Once, and not per request: the provider is stateless with respect to a
 * request by construction — the tenant arrives through
 * `withFeatureFlagEvaluationScope` — and §34's process-wide cache lives behind
 * it, which a per-request provider would throw away on every call. The guard
 * is the memoized client rather than a boolean, so "registered" and "the
 * client we hand out" cannot disagree.
 *
 * Called from `src/instrumentation.ts` so a server that has served no request
 * yet is already able to evaluate, and again from the accessor so that a
 * script, a test or a runtime whose instrumentation did not run still gets a
 * provider rather than the SDK's no-op — which would answer every flag with
 * the caller's default and look exactly like a capability that is switched
 * off.
 */
export function registerFeatureFlagProvider(
  source: FeatureFlagSource = databaseFeatureFlags,
): Client {
  if (client === undefined) {
    OpenFeature.setProvider(FEATURE_FLAG_DOMAIN, new MicsFeatureFlagProvider(source));
    client = OpenFeature.getClient(FEATURE_FLAG_DOMAIN);
  }

  return client;
}

/** What one key resolves to for one request. */
export type FeatureFlagEvaluation = {
  readonly key: FeatureFlagKey;
  readonly enabled: boolean;
  /**
   * §28's per-feature JSON, as stored, or `null` when no applicable row
   * carries one. `unknown` because the feature that owns the key is the only
   * thing that can say what a valid configuration is, and it parses it at its
   * own boundary (CODING_STANDARDS 2.4).
   */
  readonly config: unknown;
};

/**
 * Evaluates one flag for one request: is this capability available here, and
 * with what configuration?
 *
 * Both halves go through the OpenFeature client — the boolean through
 * `getBooleanDetails` and §28's config through `getObjectDetails` — rather
 * than through a second path into the provider, so replacing the provider
 * replaces both (§24).
 *
 * The context is the resolved `TenantRequestContext` and the environment is
 * `serverEnv()`'s (§30, CODING_STANDARDS 3.1). There is no parameter for a
 * municipality, so no caller can supply one.
 *
 * The default handed to the SDK is the registry's, which is `false` for every
 * declared flag (CODING_STANDARDS 5.2). It is what comes back for an unknown
 * key, for a provider that threw, and for a store that is unreachable — §35's
 * failsafe, and the reason a typo cannot activate a capability.
 *
 * The boolean and the config are two evaluations of one flag, and the memo
 * they share reads the tenant's rows once, so they cannot report the on-ness
 * of one write beside the parameters of another. That memo outlives this call:
 * it is keyed on the request's context, so a second `evaluateFeatureFlag` for
 * the same request costs nothing either, and behind it sits §34's TTL cache
 * for the requests that follow (ADR-0010).
 */
export async function evaluateFeatureFlag(
  context: TenantRequestContext,
  key: FeatureFlagKey,
): Promise<FeatureFlagEvaluation> {
  const environment = serverEnv().FEATURE_FLAG_ENVIRONMENT;
  const evaluationContext = flagEvaluationContext(context, environment);
  const flags = registerFeatureFlagProvider();

  return withFeatureFlagEvaluationScope(context, environment, async () => {
    const enabled = await flags.getBooleanDetails(key, safeDefault(key), evaluationContext);
    // `null` is the default, and it is what an applicable row with no `config`
    // resolves to: absent configuration, for the feature's own defaults to
    // stand in for.
    const config = await flags.getObjectDetails(key, null, evaluationContext);
    const scope = currentFeatureFlagEvaluationScope();

    if (scope !== null) {
      scope.evaluations.total += 2;
      scope.evaluations.failures +=
        Number(enabled.errorCode !== undefined) + Number(config.errorCode !== undefined);
    }

    return { key, enabled: enabled.value, config: config.value };
  });
}

/**
 * Every declared flag, for the surfaces that need the whole picture — the read
 * endpoint this ticket demonstrates on two hostnames, and the evaluated values
 * a page hands the browser (§32).
 *
 * One scope around the whole set, so the five keys are answered from one read
 * of the tenant's rows rather than from five. Sequential inside it for the
 * same reason: the first evaluation is the one that reads, and firing them
 * concurrently would have all five miss the memo at once.
 */
export async function evaluateFeatureFlags(
  context: TenantRequestContext,
): Promise<FeatureFlagEvaluation[]> {
  const environment = serverEnv().FEATURE_FLAG_ENVIRONMENT;

  return withFeatureFlagEvaluationScope(context, environment, async () => {
    const evaluations: FeatureFlagEvaluation[] = [];

    for (const key of FEATURE_FLAG_KEYS) {
      evaluations.push(await evaluateFeatureFlag(context, key));
    }

    return evaluations;
  });
}

/**
 * Drops the registration, so a test can bind a source of its own.
 *
 * Exported from the module rather than reached into: the memoized client above
 * is module state, and a test that reassigned it would be relying on how the
 * registration happens to be stored.
 */
export async function resetFeatureFlagProvider(): Promise<void> {
  client = undefined;

  await OpenFeature.clearProviders();
}
