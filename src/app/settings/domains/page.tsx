import type { Metadata } from "next";

import type { DomainListPayload } from "@/app/api/domains/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { hasPermission } from "@/lib/authorization/permissions";
import { resolveRequestContext } from "@/modules/auth";
import { MINIMUM_VERIFICATION_INTERVAL_MS } from "@/modules/domains";
import { currentTenant } from "@/modules/tenants/current-tenant";

import { DomainManager, type DomainControls } from "./domain-manager";

export const metadata: Metadata = {
  title: "Domains",
  description: "The addresses this municipality is served on, and where each one is in setup.",
};

/**
 * Where a municipal administrator onboards their own domain (PRD §8.3, §12,
 * §87; ticket 142).
 *
 * A server component that queries nothing of its own: it reads `/api/domains`
 * as the signed-in user, so the §21.3 check governing the API governs the page
 * too and there is no privileged internal path beside it (ADR-0001's
 * amendment). Every control on it writes back through tickets 137–141's routes.
 *
 * There is no navigation shell yet (ticket 45), so it is reached by its address.
 */

/**
 * Which of the five `org:domain:*` controls this request may be offered, or
 * nothing at all — the UX half of §63, and criterion 6 in its entirety.
 *
 * **Hiding a control is not what stops anybody.** Every route behind these
 * controls refuses independently (`src/app/api/domains/authorize.ts`,
 * CODING_STANDARDS 1.6); what hiding buys is an administrator never being
 * handed a button whose every press is refused. §21.3 makes the five separate
 * grants on purpose — somebody who may read the list is not thereby somebody
 * who may redirect where the municipality is served — so each control is
 * checked on its own key rather than on one "domain admin" flag.
 *
 * Both halves of authorization, in the pairing the routes apply: the
 * permission answers *may they do this at all*, and the scope answers *to which
 * rows* (§22.1, CODING_STANDARDS 1.3). A municipality's hostnames carry no
 * barangay, so a barangay-scoped actor reaches none of them and is offered
 * nothing; an absent scope denies rather than widens (1.4).
 *
 * All the refusals collapse into one `null`, as `brandingEditorAccess` argues:
 * a resolution that refused and a hostname naming no municipality must learn
 * nothing about a municipality from which page they were served (§15,
 * CODING_STANDARDS 7.2). Reading is the floor — without `org:domain:read`
 * there is no list to put any other control beside.
 */
async function domainSettingsAccess(): Promise<DomainControls | null> {
  const [resolution, tenant] = await Promise.all([resolveRequestContext(), currentTenant()]);

  if (resolution.kind !== "RESOLVED" || tenant.kind !== "TENANT") {
    return null;
  }

  const { context } = resolution;

  if (context.scope?.kind !== "MUNICIPALITY" || !hasPermission(context, "org:domain:read")) {
    return null;
  }

  return {
    register: hasPermission(context, "org:domain:create"),
    recheck: hasPermission(context, "org:domain:verify"),
    makePrimary: hasPermission(context, "org:domain:update"),
    remove: hasPermission(context, "org:domain:remove"),
  };
}

export default async function DomainSettingsPage() {
  const controls = await domainSettingsAccess();

  if (controls === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot manage domains here. Ask a municipal administrator if you need to."
      />
    );
  }

  const result = await serverApiFetch<DomainListPayload>("/api/domains");

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Domains</h1>
        <p className="text-muted-foreground">
          The addresses your municipality is served on. A domain of your own starts serving
          once its DNS records are in place and checked.
        </p>
      </header>

      {result.ok ? (
        <DomainManager
          initial={result.data}
          controls={controls}
          // Handed down rather than imported by the client component: the
          // constant lives in a module that carries repositories, which the
          // browser bundle may not reach (CODING_STANDARDS 6.6).
          minimumIntervalMs={MINIMUM_VERIFICATION_INTERVAL_MS}
        />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
