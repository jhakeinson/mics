import type { Metadata } from "next";

import type { ClassificationThresholdsPayload } from "@/app/api/settings/thresholds/payload";
import { mayReadSettings, mayUpdateSettings } from "@/app/api/settings/authorize";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";

import { ThresholdsEditor } from "./editor";

export const metadata: Metadata = {
  title: "Age classification",
  description: "The ages at which this municipality's residents become adults and seniors.",
};

/**
 * Where a municipal administrator sets §40's classification thresholds
 * (PRD §40, §21.3; #76, story 8).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/settings/thresholds` as the signed-in user, so the §21.3 check
 * governing the API governs the page too and there is no privileged internal
 * path beside it (ADR-0001's amendment). The form writes back through the same
 * route.
 */

/**
 * What this caller may do here, or nothing at all — the UX half of §63.
 *
 * Two answers rather than one, because §21.3 makes reading the thresholds and
 * moving them separate grants (ADR-0021): a municipal employee holds
 * `org:setting:read` alone and is shown the numbers, because §40's
 * classification is stored nowhere and the setting is the only way to check
 * the derivation behind a Senior citizen. Handing them a save button whose
 * every press is refused would be a worse answer than showing them the values.
 *
 * Both halves of authorization, through the route's own authorizer rather than
 * a copy of it (§22.1, CODING_STANDARDS 1.3): a page that checked the
 * permission and forgot the scope would offer a barangay administrator a form
 * the route refuses. An absent scope denies rather than widens (1.4).
 *
 * The refusals collapse into one `null` on purpose. A resolution that refused,
 * and a hostname that names no municipality, are a signed-in visitor on the
 * platform's own hostname or on a hostname belonging to nobody, and neither
 * may learn anything about a municipality from which page they were served
 * (§15, CODING_STANDARDS 7.2).
 */
async function thresholdsAccess(): Promise<{ mayUpdate: boolean } | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;

  return mayReadSettings(context) ? { mayUpdate: mayUpdateSettings(context) } : null;
}

export default async function ThresholdsPage() {
  const access = await thresholdsAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot see this municipality's settings. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store`: ADR-0004's key covers the tenant, the actor's role, their
  // permissions and their scope, and these two numbers decide how every
  // resident in the municipality reads (ADR-0020) — an entry served here from
  // before a save would show an administrator the pair they just replaced.
  const result = await serverApiFetch<ClassificationThresholdsPayload>(
    "/api/settings/thresholds",
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Age classification</h1>
        <p className="text-muted-foreground">
          The ages your municipality uses to decide who is a minor and who is a senior
          citizen. These apply to your municipality only.
        </p>
      </header>

      {result.ok ? (
        <ThresholdsEditor initial={result.data} readOnly={!access.mayUpdate} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
