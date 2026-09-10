import type { EvaluationContext } from "@openfeature/server-sdk";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import type { FeatureFlagEnvironment } from "./environment";

/**
 * §30's evaluation context: the four values a flag is targeted on, and the one
 * place they are assembled.
 *
 * The whole of §30 is about where each value comes from, and the builder below
 * is how that is enforced rather than remembered. It takes a resolved
 * `TenantRequestContext` and nothing else — no request, no query string, no
 * body, no headers — so there is no parameter through which a caller could
 * name a municipality (§14, CODING_STANDARDS 1.1). A `municipalityId` a client
 * sends does not reach this file; it is not that it is checked and rejected,
 * it is that the function that would have to read it does not exist.
 *
 * The reverse direction is untrusted by comparison. The context the provider
 * receives is not this object: OpenFeature merges the global, client and
 * invocation contexts before a provider sees one, so what arrives is a plain
 * map that has been through the SDK. The readers below therefore parse it and
 * return sentinels (CODING_STANDARDS 2.1), and the provider compares what they
 * return against the tenant the request actually resolved to.
 */

/**
 * §30's shape. Assignable to OpenFeature's `EvaluationContext` — the SDK takes
 * any map — but named, so the four fields have a definition a test can hold
 * the builder to.
 */
export type FlagEvaluationContext = EvaluationContext & {
  /** The Clerk user id, which is §30's targeting key. */
  readonly targetingKey: string;
  /** The hostname-resolved tenant (§13, §14), never a value a client sent. */
  readonly municipalityId: string;
  /** The role in the organization the request was reconciled to (§16.1, §20.1). */
  readonly role: string | null;
  /** Server configuration (§30), read once by the accessor. */
  readonly environment: FeatureFlagEnvironment;
};

/**
 * The one builder.
 *
 * `environment` is a parameter rather than read from `serverEnv()` here, for
 * the reason the repository takes one too: this file is pure, and a test that
 * wants to evaluate as `production` should not have to reconfigure the
 * process. Its trustworthy origin is still server configuration — the accessor
 * is the only caller and reads it from `serverEnv()`.
 *
 * Nothing else about the actor travels: not their permissions, not their
 * scope, not their ip. A flag decides whether a capability exists, never
 * whether this user may invoke it (§33, CODING_STANDARDS 1.5), so targeting on
 * a permission would be building the confusion the rule forbids.
 */
export function flagEvaluationContext(
  context: TenantRequestContext,
  environment: FeatureFlagEnvironment,
): FlagEvaluationContext {
  return {
    targetingKey: context.clerkUserId,
    municipalityId: context.municipalityId,
    // The *mirrored* role since #59, not the session's claim (§16.2). Right for
    // §27's targeting for the same reason it is right for §46: targeting asks
    // who someone is, not what they may do, and a flag is never a permission
    // (CODING_STANDARDS 1.5) — so a role the webhook has not mirrored yet
    // narrows a capability late rather than granting access early.
    role: context.actorRole,
    environment,
  };
}

/** The tenant a merged evaluation context claims, or `null` if it names none. */
export function municipalityIdOf(context: EvaluationContext): string | null {
  return typeof context.municipalityId === "string" ? context.municipalityId : null;
}

/**
 * The role a merged evaluation context carries, or `null`.
 *
 * Absent and "explicitly no role" are the same answer here, and both deny a
 * role-targeted flag (CODING_STANDARDS 1.4).
 */
export function roleOf(context: EvaluationContext): string | null {
  return typeof context.role === "string" ? context.role : null;
}
