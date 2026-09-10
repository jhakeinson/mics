import type { Metadata } from "next";

import type { MunicipalityListPayload } from "@/app/api/municipalities/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { currentScopeKey, serverApiFetch } from "@/lib/api/server-fetch";
import { serverEnv } from "@/lib/env";

import { MunicipalityRegister } from "./register";

export const metadata: Metadata = {
  title: "Municipalities",
  description: "The platform's tenants, and the state each one is provisioned in.",
};

/**
 * The platform administrator's tenant register (PRD §57, §21.4).
 *
 * A server component with no query of its own: it reaches
 * `/api/municipalities` as the signed-in user, so the §21.4 check that governs
 * the API governs the page too and there is no privileged internal path beside
 * it (ADR-0001's amendment). An organization member reaching this URL is
 * refused by that read, and sees the refusal instead of the form — hiding the
 * form is the UX half; the route handler is the enforcement (§63,
 * CODING_STANDARDS 1.6).
 */
export default async function MunicipalitiesPage() {
  const [result, scopeKey] = await Promise.all([
    serverApiFetch<MunicipalityListPayload>("/api/municipalities"),
    // ADR-0004's discriminator, read on the server and handed to the browser
    // exactly as `/diagnostics` hands it to its probe. §21.4's invitation
    // dialog reads one municipality's barangays from the browser, and a
    // cacheable read carries this or is refused — it is not a credential and
    // buys nothing: the handler recomputes it from the hostname-resolved tenant
    // and the Clerk session, so a forged or borrowed one is refused exactly as
    // an absent one is (`@/lib/api/scope-key`).
    currentScopeKey(),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Municipalities</h1>
        <p className="text-muted-foreground">
          Each municipality is provisioned in two systems, and is usable only once both
          exist.
        </p>
      </header>

      {result.ok ? (
        <MunicipalityRegister
          initial={result.data}
          // Read on the server and handed down, rather than read in the
          // browser: configuration goes through `serverEnv()`, which is what
          // makes a misconfigured deployment fail at boot (CODING_STANDARDS 3.1).
          rootDomain={serverEnv().NEXT_PUBLIC_ROOT_DOMAIN}
          scopeKey={scopeKey}
        />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
