import type { Metadata } from "next";

import type { FeatureFlagSummaryPayload } from "@/app/api/platform/feature-flags/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { featureFlagAdministrationAccess } from "./access";
import { FeatureFlagIndex } from "./flag-index";

export const metadata: Metadata = {
  title: "Feature flags",
  description: "Every capability the platform declares, and how far each rollout has got.",
};

/**
 * The super administrator's rollout board (PRD §36, §88, §21.4).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/platform/feature-flags` as the signed-in user, so the §21.4 check
 * governing the API governs the page too and there is no privileged internal
 * path beside it (ADR-0001's amendment). Every toggle below writes back
 * through the same routes, which refuse the caller independently of what this
 * page chose to render (§63, CODING_STANDARDS 1.6).
 *
 * This is the index: every declared key, its platform-wide default in each of
 * §30's environments, and the counts that say whether a rollout has started —
 * and the global default toggle, so withdrawing a misbehaving capability from
 * everyone is one action here rather than a release (§36). Which
 * municipalities have it on by name is one flag's own page,
 * `./[key]/page.tsx`, because that is the shape the API answers it in and the
 * shape a rollout is actually read in: five keys times four environments times
 * every tenant is not a table anybody scans.
 */
export default async function PlatformFeatureFlagsPage() {
  const access = await featureFlagAdministrationAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot administer the platform's feature flags. Ask a platform administrator if you need to."
      />
    );
  }

  const result = await serverApiFetch<{ flags: FeatureFlagSummaryPayload[] }>(
    "/api/platform/feature-flags",
  );

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Feature flags</h1>
        <p className="text-muted-foreground">
          Every capability the platform declares. A flag decides whether a capability
          exists for a municipality; it grants nobody permission to use it.
        </p>
      </header>

      {result.ok ? (
        <FeatureFlagIndex initial={result.data.flags} mayUpdate={access.mayUpdate} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
