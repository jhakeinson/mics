import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { FeatureFlagRolloutPayload } from "@/app/api/platform/feature-flags/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { isFeatureFlagKey } from "@/lib/feature-flags/registry";
import { featureFlagLabel } from "@/lib/feature-flags/labels";

import { featureFlagAdministrationAccess } from "../access";
import { FeatureFlagRollout } from "./rollout";

export const metadata: Metadata = {
  title: "Rollout status",
  description: "Which municipalities have this capability, and what it runs with.",
};

/**
 * One flag's rollout status (PRD §36, §29): every municipality by name in
 * every environment, the platform-wide default they inherit, and the writes
 * that change either.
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
export default async function FeatureFlagRolloutPage({ params }: PageProps<"/platform/feature-flags/[key]">) {
  const { key } = await params;
  const access = await featureFlagAdministrationAccess();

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

  const result = await serverApiFetch<FeatureFlagRolloutPayload>(
    `/api/platform/feature-flags/${key}`,
  );

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">
          {featureFlagLabel(key)}
        </h1>
        <p className="text-muted-foreground">
          Which municipalities have this capability, in which environment, and what it
          runs with. A municipality with no override of its own inherits the
          platform-wide default.
        </p>
      </header>

      {result.ok ? (
        <FeatureFlagRollout rollout={result.data} mayUpdate={access.mayUpdate} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
