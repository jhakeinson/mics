import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { FailureState } from "@/components/failure/failure-state";

import { residentRegistryAccess } from "../access";
import { RegisterResidentForm } from "./register-form";

export const metadata: Metadata = {
  title: "Register a resident",
  description: "Add a resident to this barangay's records.",
};

/**
 * Where a barangay employee registers a resident (PRD §38, §45, §21.3; #73).
 *
 * A server component that queries nothing of its own: the form writes to
 * `/api/residents` as the signed-in user, so the §21.3 checks and the §33 gate
 * governing that route govern this page too, and there is no privileged
 * internal path beside it (ADR-0001's amendment).
 *
 * A municipality without `resident_registry` has no page here at all: the 404
 * is what a URL naming a page that does not exist answers, so a capability the
 * tenant does not have reads as one that does not exist (§33, ADR-0013).
 *
 * The municipality and the barangay are stated rather than offered. There is
 * no input for either, because the contract has no field for either — the
 * municipality is the hostname's and the barangay is the actor's own scope
 * (§14, §22.1) — which is exactly why a record cannot be filed against the
 * wrong unit.
 */
export default async function RegisterResidentPage() {
  const access = await residentRegistryAccess();

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which municipality and which flag decided it are
    // in the log, not on the page.
    notFound();
  }

  if (!access.mayRegister) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot register residents in a barangay. Only barangay staff register residents; ask a municipal administrator if you need to."
      />
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">
          Register a resident
        </h1>
        <p className="text-muted-foreground">
          {/*
            Said plainly rather than shown as a disabled input. A greyed-out
            barangay picker would suggest there is a choice being withheld;
            there is no choice, and no field, which is what makes filing a
            record against the wrong unit impossible (§14, §22.1).

            The barangay is not named here, and that is deliberate too: §21.3
            grants a barangay employee no permission to read the municipality's
            roster, and widening authorization to decorate a sentence would be
            the wrong trade. The resident's own page names it, from the record
            that was written.
          */}
          The record is filed in your own barangay, in this municipality. There
          is nothing to choose — and nothing that can put it somewhere else.
        </p>
      </header>

      <RegisterResidentForm />
    </main>
  );
}
