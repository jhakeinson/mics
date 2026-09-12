import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ResidentPayload } from "@/app/api/residents/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { residentRegistryAccess } from "../../access";
import { EditResidentForm } from "./edit-form";

export const metadata: Metadata = {
  title: "Edit a resident",
  description: "Correct a resident's record.",
};

/**
 * Where a barangay employee corrects a detail or records a move (PRD §39,
 * §46, §79; #74).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/residents/[id]` to fill the form in and the form writes back to the
 * same path, so the §21.3 permission, the §22.1 scope and the §33 gate
 * governing those handlers govern this page too (ADR-0001's amendment).
 * Nothing here is enforcement — every refusal below is repeated by the route
 * on the save (§63, CODING_STANDARDS 1.6).
 *
 * The read is the ordinary one and not a privileged variant, which is what
 * makes §79 hold on this surface for free: an id naming another
 * municipality's resident, or a barangay this actor's scope does not reach,
 * is refused by the same code that refuses an id naming nothing, and this
 * page answers all three with the same 404 a municipality without the
 * capability gets (§15, CODING_STANDARDS 7.2).
 *
 * The form is filled from the payload, which for this caller always carries
 * the mobile number: the grant that puts it on the wire is the grant that
 * reaches this page (§51, §73). The resident code is shown above the form and
 * is not an input — it is allocated once and never changes (ADR-0003).
 *
 * An **archived** record reaches this page now that its own page is readable
 * (#97) and is answered with a refusal rather than a form, because the route
 * behind the form refuses the patch on the record's state (§47).
 */
export default async function EditResidentPage({
  params,
}: PageProps<"/residents/[id]/edit">) {
  const [{ id }, access] = await Promise.all([params, residentRegistryAccess()]);

  if (access === null) {
    notFound();
  }

  if (!access.mayEdit) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot change this municipality's resident records. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store` and the tag, for the reason the resident's own page gives:
  // ADR-0004's key does not cover the capability's state, and a form filled
  // from an entry written before a save would offer a clerk the row their
  // colleague replaced.
  const result = await serverApiFetch<ResidentPayload>(`/api/residents/${id}`, {
    cache: "no-store",
    tags: ["residents"],
  });

  if (!result.ok) {
    if (result.error.code === "NOT_FOUND" || result.error.code === "FEATURE_DISABLED") {
      notFound();
    }

    return (
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
        <ApiErrorAlert error={result.error} />
      </main>
    );
  }

  const resident = result.data;

  if (resident.archived !== null) {
    /*
      §47's archived record has no edit surface (#97). Not a 404 — the record
      is readable and the reader is looking at it — and not a form that saves
      into a `CONFLICT` either: the route refuses the patch on the record's
      state, so offering the inputs would be offering something every save is
      refused on (CODING_STANDARDS 1.6). The way forward is the restore on the
      record's own page, which is what the message points at.
    */
    return (
      <FailureState
        title="This record is archived"
        message="An archived resident's record cannot be edited. Restore it from the record's page first."
      />
    );
  }

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Edit resident</h1>
        <p className="text-muted-foreground">
          {/*
            The three things this form cannot move, stated rather than shown
            as disabled inputs. §43's code is immutable (ADR-0003), and the
            municipality and the barangay are the hostname's and the record's
            — there is no field for any of them in the contract, so there is
            nothing here to grey out (§14, §22.1).
          */}
          Resident code{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
            {resident.residentCode}
          </code>{" "}
          · Barangay {resident.barangayName}. Neither changes, and neither does
          the municipality.
        </p>
        <Link
          href={`/residents/${resident.id}`}
          className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          Back to the record
        </Link>
      </header>

      <EditResidentForm resident={resident} />
    </main>
  );
}
