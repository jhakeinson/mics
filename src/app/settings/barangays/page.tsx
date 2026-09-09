import type { Metadata } from "next";

import type { BarangayListPayload } from "@/app/api/barangays/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { barangayAccess } from "./access";
import { BarangayRegister } from "./register";

export const metadata: Metadata = {
  title: "Barangays",
  description: "The barangays this municipality is made up of.",
};

/**
 * Where a municipal administrator manages their municipality's barangays
 * (PRD §55, §21.3; #57).
 *
 * A server component that queries nothing of its own: it reads `/api/barangays`
 * as the signed-in user, so the §21.3 checks governing that route govern the
 * page too and there is no privileged internal path beside it (ADR-0001's
 * amendment). Every write goes back through the same routes, which refuse the
 * caller independently of what this page rendered (§63,
 * CODING_STANDARDS 1.6).
 *
 * The municipality is the hostname's throughout. There is no id in the path,
 * none in the read and none in any write — the repository builds the predicate
 * from the resolved context (§61, CODING_STANDARDS 1.1) — so this screen has no
 * way to spell another municipality's roster.
 */
export default async function BarangaysPage() {
  const access = await barangayAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot manage this municipality's barangays. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store`: ADR-0004's cache key is the tenant and the actor's scope, and
  // the roster is not part of it, so a cached list would outlive the create or
  // the deactivation that changed it and keep showing a barangay as accepting
  // records after it stopped.
  const result = await serverApiFetch<BarangayListPayload>("/api/barangays", {
    cache: "no-store",
  });

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Barangays</h1>
        <p className="text-muted-foreground">
          The units this municipality is made up of, and which of them accept
          new records. A barangay is never deleted — deactivating one keeps its
          history and stops it taking new records.
        </p>
      </header>

      {result.ok ? (
        <BarangayRegister
          initial={result.data}
          mayCreate={access.mayCreate}
          mayUpdate={access.mayUpdate}
        />
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}
