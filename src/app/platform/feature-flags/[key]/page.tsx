import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { FeatureFlagRolloutPayload } from "@/app/api/platform/feature-flags/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { serverEnv } from "@/lib/env";
import {
  FEATURE_FLAG_ENVIRONMENTS,
  type FeatureFlagEnvironment,
} from "@/lib/feature-flags/environment";
import { featureFlagLabel } from "@/lib/feature-flags/labels";
import { isFeatureFlagKey } from "@/lib/feature-flags/registry";

import { featureFlagAdministrationAccess } from "../access";
import { EnvironmentNav } from "./environment-nav";
import { FeatureFlagRollout } from "./rollout";

export const metadata: Metadata = {
  title: "Rollout status",
  description: "Which municipalities have this capability, and what it runs with.",
};

/**
 * One flag's rollout status (PRD §36, §29): every municipality by name, the
 * platform-wide default they inherit, and the writes that change either.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/platform/feature-flags/[key]` as the signed-in user, so §21.4 governs
 * the page exactly as it governs the route (ADR-0001's amendment), and every
 * write below goes back through the routes that refuse the caller
 * independently of what this page rendered (§63, CODING_STANDARDS 1.6).
 *
 * The key is validated here before it reaches a URL, the same way
 * `featureFlagRouteKey` validates it before it reaches a query. An undeclared
 * key is `notFound()` rather than a passed-through 422: a *page* for a
 * capability the platform does not declare does not exist, whereas the API's
 * answer is about a request that named one.
 */

/**
 * The environment being read, from the query string (CODING_STANDARDS 6.5).
 *
 * An unrecognised value falls back rather than throwing, because it is
 * untrusted input and there is a safe answer to give (CODING_STANDARDS 2.1) —
 * and the fallback is the deployment's *own* environment, read through
 * `serverEnv()` (§30), which is the one an administrator most often means. It
 * is only which rows are on screen: §30 keeps the environment a write lands in
 * out of the client's hands entirely, and the platform contract requires it in
 * the body explicitly so the most consequential write is not the easiest one
 * to make by accident.
 */
function selectedEnvironment(value: string | string[] | undefined): FeatureFlagEnvironment {
  return FEATURE_FLAG_ENVIRONMENTS.find((environment) => environment === value)
    ?? serverEnv().FEATURE_FLAG_ENVIRONMENT;
}

export default async function FeatureFlagRolloutPage({
  params,
  searchParams,
}: PageProps<"/platform/feature-flags/[key]">) {
  const [{ key }, query, access] = await Promise.all([
    params,
    searchParams,
    featureFlagAdministrationAccess(),
  ]);

  // Authority before existence, so the set of declared keys is not something a
  // signed-in visitor with no platform grant can probe by URL
  // (CODING_STANDARDS 7.2).
  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot administer the platform's feature flags. Ask a platform administrator if you need to."
      />
    );
  }

  if (!isFeatureFlagKey(key)) {
    notFound();
  }

  const environment = selectedEnvironment(query.environment);
  const result = await serverApiFetch<FeatureFlagRolloutPayload>(
    `/api/platform/feature-flags/${key}`,
  );
  const rollout = result.ok
    ? result.data.environments.find((entry) => entry.environment === environment)
    : undefined;

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">{featureFlagLabel(key)}</h1>
        <p className="text-muted-foreground">
          Which municipalities have this capability, in which environment, and what it
          runs with. A municipality with no override of its own inherits the
          platform-wide default.
        </p>
      </header>

      <EnvironmentNav flagKey={key} selected={environment} />

      {!result.ok ? (
        <ApiErrorAlert error={result.error} />
      ) : rollout === undefined ? (
        /*
         * The read succeeded and said nothing about this environment, which is
         * a deployment whose `FEATURE_FLAG_ENVIRONMENT` the API does not
         * report — a configuration fault, not something the administrator did.
         * §85's plain language rather than an empty table that would read as
         * "no municipalities have this".
         */
        <FailureState
          title="This environment is not configured"
          message="We could not read the rollout for this environment. Choose another, and contact your system administrator if it keeps happening."
        />
      ) : (
        <FeatureFlagRollout flagKey={key} environment={rollout} mayUpdate={access.mayUpdate} />
      )}
    </main>
  );
}
