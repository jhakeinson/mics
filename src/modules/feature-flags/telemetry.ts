import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { serverEnv } from "@/lib/env";
import { safeErrorSummary } from "@/lib/errors/diagnostic";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { createLogger, type Logger } from "@/lib/logging/logger";

import type { FeatureFlagEvaluationScope } from "./evaluation-scope";

/**
 * What evaluation reports about itself (PRD §35, §86, CODING_STANDARDS 7.3):
 * what a request's flags cost, and — the line that matters at three in the
 * morning — that the store is unreachable and capability is degrading rather
 * than the application failing.
 *
 * The correlation id comes off the resolved `TenantRequestContext` rather than
 * from `requestLogger()`. Both are the id the middleware minted, but the
 * context already carries it, and reading it here would mean reaching for
 * `next/headers` from inside a provider that also runs from a script and from
 * a test — a logger that throws where there is no request would make
 * observability the thing that breaks evaluation.
 */

function loggerFor(context: TenantRequestContext): Logger {
  return createLogger({
    level: serverEnv().LOG_LEVEL,
    correlationId: context.correlationId,
  });
}

/**
 * The store could not be read, so every flag in this request answers with its
 * safe default (§35).
 *
 * `error`, not `warn`: nothing is refused and no user sees a failure, which is
 * exactly why it needs to be loud. An outage that only showed up as
 * capabilities quietly switching themselves off is the failure mode this line
 * exists to prevent.
 *
 * Called once per read, and the per-request memo means one request performs
 * one read — so a page evaluating every declared key logs this once and not
 * once per key.
 */
export function logFeatureFlagStoreUnavailable(
  context: TenantRequestContext,
  environment: FeatureFlagEnvironment,
  cause: unknown,
): void {
  loggerFor(context).error(
    "Feature flag store unreachable; evaluation degrades to the safe default",
    {
      event: "feature_flags.store_unavailable",
      environment,
      municipalityId: context.municipalityId,
      failureReason: "STORE_UNAVAILABLE",
      // Database errors may quote a connection URL, SQL parameters or rows.
      // An outage signal needs no arbitrary driver message or stack (§73).
      thrownType: cause instanceof Error ? "Error" : typeof cause,
      ...safeErrorSummary(cause),
    },
  );
}

/**
 * What this request's flags cost: which layer answered, and the process's hit
 * and miss counters as of the read (§35's observability, under the request's
 * correlation id per CODING_STANDARDS 7.3).
 *
 * `info`, and not the `debug` a per-request cost line would otherwise deserve:
 * §86 lists "feature-flag cache hit/miss metrics" among the things *production*
 * logging should include, and `LOG_LEVEL` defaults to `info`. A metric nobody
 * can see at the deployed level is not observability. The counters are
 * cumulative on purpose — the hit rate is the thing worth watching, and it
 * cannot be computed from one request's single read.
 *
 * Nothing here may throw. It runs as evaluation unwinds, including when
 * evaluation is unwinding because the store is down, and a logger that failed
 * then would replace a degraded answer with a broken request.
 */
export function reportFeatureFlagEvaluationCost(scope: FeatureFlagEvaluationScope): void {
  const { memoHits, cacheHits, cacheMisses, lastCacheRead } = scope.reads;

  if (scope.evaluations.total === 0 && memoHits === 0 && cacheHits === 0 && cacheMisses === 0) {
    return;
  }

  try {
    loggerFor(scope.context).info("Feature flag evaluation cost", {
      event: "feature_flags.evaluation",
      durationMs: Math.max(0, performance.now() - scope.startedAt),
      evaluations: { ...scope.evaluations },
      environment: scope.environment,
      municipalityId: scope.context.municipalityId,
      reads: { memoHits, cacheHits, cacheMisses },
      ...(lastCacheRead === undefined
        ? {}
        : {
            cache: {
              outcome: lastCacheRead.outcome,
              ttlMs: lastCacheRead.ttlMs,
              ...lastCacheRead.stats,
            },
          }),
    });
  } catch {
    // Observability is not worth a request.
  }
}
