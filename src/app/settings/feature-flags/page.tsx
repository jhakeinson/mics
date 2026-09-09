import type { Metadata } from "next";

import type { DelegatedFeatureFlagsReadPayload } from "@/app/api/feature-flags/settings/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { hasPermission } from "@/lib/authorization/permissions";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";

import { DelegatedFeatureFlags } from "./delegated-flags";

export const metadata: Metadata = {
  title: "Optional features",
  description: "The capabilities this municipality can turn on for itself.",
};

/**
 * Where a municipal administrator adopts — or drops — an optional capability
 * for their own municipality (PRD §36, §21.3; #52).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/feature-flags/settings` as the signed-in user, so the §21.3 checks
 * governing that route govern the page too and there is no privileged internal
 * path beside it (ADR-0001's amendment). Each toggle writes back through
 * `PUT /api/feature-flags/settings/[key]`, which refuses the caller
 * independently of what this page rendered (§63, CODING_STANDARDS 1.6).
 *
 * Platform-controlled flags are absent, and nothing here says they exist. That
 * is not a filter this page applies: the module lists the delegable keys
 * rather than the full set, so there is no condition here to forget and no
 * count that would give the rest away (CODING_STANDARDS 7.2). The page cannot
 * name a flag the response did not carry.
 *
 * The municipality is the hostname's throughout. There is no id in the path,
 * none in the read, and none in any write — the route builds the row key from
 * the resolved context (§61, CODING_STANDARDS 1.1) — so this screen has no way
 * to spell another municipality's row.
 */

/**
 * What this request may do with the municipality's optional capabilities, or
 * nothing at all.
 *
 * Both halves of authorization, in the pairing
 * `src/app/api/feature-flags/settings/authorize.ts` applies: the permission
 * answers *may they do this at all* and the scope answers *which rows* (§22.1,
 * CODING_STANDARDS 1.3). A barangay-scoped actor reaches no municipality-wide
 * row, so they reach no page — otherwise they would be handed toggles whose
 * every save the route refuses. An absent scope denies rather than widens
 * (1.4).
 *
 * `org:feature_flag:read` and `org:feature_flag:update` are asked separately
 * because §21.3 grants them separately: an actor who may see what their
 * municipality has adopted without adopting another sees the list and no
 * toggles, and neither the page nor the route changes to allow it.
 *
 * Every refusal collapses into one `null`. A resolution that refused, and a
 * hostname that names no municipality, are a signed-in visitor on the
 * platform's own hostname or on a hostname belonging to nobody, and neither
 * may learn anything about a municipality from which page they were served
 * (§15, CODING_STANDARDS 7.2).
 */
async function delegatedFlagAccess(): Promise<{ mayUpdate: boolean } | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;

  if (
    !hasPermission(context, "org:feature_flag:read") ||
    context.scope?.kind !== "MUNICIPALITY"
  ) {
    return null;
  }

  return { mayUpdate: hasPermission(context, "org:feature_flag:update") };
}

export default async function OptionalFeaturesPage() {
  const access = await delegatedFlagAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot change this municipality's optional features. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store`, unlike the branding page's read: ADR-0004's cache key is the
  // tenant and the actor's scope, and a capability's on-ness is not part of
  // it, so a cached list would outlive the toggle that changed it and keep
  // showing a capability the municipality had just dropped.
  const result = await serverApiFetch<DelegatedFeatureFlagsReadPayload>(
    "/api/feature-flags/settings",
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Optional features</h1>
        <p className="text-muted-foreground">
          Capabilities your municipality can turn on for itself. Turning one on makes it
          available here; who may use it is still decided by each person&apos;s role.
        </p>
      </header>

      {result.ok ? (
        <DelegatedFeatureFlags flags={result.data.flags} mayUpdate={access.mayUpdate} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
