import type { Metadata } from "next";
import { notFound } from "next/navigation";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";
import { availableFeature } from "@/modules/feature-flags";
import { AUDIT_HISTORY_FLAG, recentActivityLimit } from "@/modules/reports";

import { RecentActivity } from "./recent-activity";

export const metadata: Metadata = {
  title: "Reports",
  description: "What has changed in this municipality's records.",
};

/**
 * The gated surface (PRD §29, §32, §33, §63) — the page half of the seam every
 * later module gates on.
 *
 * A capability this municipality does not have is *absent* here rather than
 * disabled: the page renders nothing at all and answers 404, which is what a
 * URL naming a page that does not exist answers. Nothing is greyed out,
 * nothing says "ask your administrator to enable reports", and no markup for
 * the panel is sent — a user is never offered something that would fail, and
 * the platform's rollout is not readable off a page (§33,
 * CODING_STANDARDS 7.2).
 *
 * The page queries nothing of its own: it reads `/api/audit-logs` as the
 * signed-in user, so the flag gate and the §21.3 permission check governing
 * that endpoint govern this page too and there is no privileged internal path
 * beside it (ADR-0001's amendment). Hiding the panel is a UX decision either
 * way; the route handler is the enforcement (CODING_STANDARDS 1.6), and
 * `tests/integration/feature-flag-gating.test.ts` proves it refuses without
 * this page's involvement.
 */

/**
 * What this request may see of the capability, or nothing at all.
 *
 * The flag is asked *before* the permission, which is the opposite of the
 * order the route handler uses, and both are deliberate. A handler must never
 * let a flag stand in for a permission, so it authorizes first and its 403 is
 * what proves the flag granted nothing (§33, CODING_STANDARDS 1.5). A page is
 * answering a different question — is there a surface here at all — and the
 * flag is what decides that: a member of a municipality without the capability
 * learns nothing about it from a page that is simply not there, whatever
 * permissions they hold.
 *
 * Every other refusal collapses into the same `notFound`. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 */
type ReportsAccess = {
  /** §28's configured page size for the panel, already evaluated. */
  limit: number;
  /** Whether this actor may read the events the panel is made of (§21.3). */
  readable: boolean;
};

async function reportsAccess(): Promise<ReportsAccess | null> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    return null;
  }

  const { context } = resolution;
  const evaluation = await availableFeature(context, AUDIT_HISTORY_FLAG);

  if (evaluation === null) {
    return null;
  }

  return {
    limit: recentActivityLimit(evaluation.config),
    // Both halves of authorization, in the pairing the endpoint applies
    // (§22.1, CODING_STANDARDS 1.3): the permission answers *may they read
    // audit events at all*, the scope answers *to which ones*, and an absent
    // scope denies rather than widens (1.4). Checked here so an actor who
    // holds neither is told so, instead of being handed a panel whose every
    // read the endpoint refuses.
    readable: hasPermission(context, "org:audit:read") && context.scope !== null,
  };
}

export default async function ReportsPage() {
  const access = await reportsAccess();

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which municipality and which flag decided it are
    // in the log, not on the page.
    notFound();
  }

  if (!access.readable) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's history. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store`, unlike the branding page's read: ADR-0004's key is the tenant
  // and the actor's scope, and the capability's on-ness is not part of it, so
  // an entry written while the flag was on would outlive the write that turned
  // it off and keep answering a surface that no longer exists.
  const result = await serverApiFetch<{ entries: AuditEntryPayload[] }>(
    `/api/audit-logs?limit=${access.limit}`,
    { cache: "no-store", tags: ["audit"] },
  );

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Reports</h1>
        <p className="text-muted-foreground">
          What has changed in your municipality&apos;s records, most recent first.
        </p>
      </header>

      {result.ok ? (
        <RecentActivity entries={result.data.entries} limit={access.limit} />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
