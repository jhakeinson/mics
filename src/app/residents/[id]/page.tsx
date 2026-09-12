import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import type { ResidentPayload } from "@/app/api/residents/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { residentRegistryAccess } from "../access";
import { ResidentDetail } from "./resident-detail";

export const metadata: Metadata = {
  title: "Resident",
  description: "One resident's record.",
};

/**
 * A resident's own page (PRD §39, §79; #73) — what was entered, and the
 * immutable code the system allocated.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/residents/[id]` as the signed-in user, so the §21.3 permission, the
 * §22.1 scope and the §33 gate governing that route govern this page too
 * (ADR-0001's amendment). In particular the *mobile number* is decided there
 * and not here — a caller who may not see it is served a payload with no such
 * field, so there is nothing on this page to hide (§51, #73).
 *
 * The edit surface is offered from here and only when §21.3 allows it — and
 * it is absent, rather than disabled, for everybody else. A municipality
 * without the capability never reaches this line at all, so the link goes
 * with the page (§33; #74). §47's archive and restore are offered the same
 * way and on their own two permissions, and which of the pair appears is the
 * *record's* state rather than the caller's (§47; #97).
 *
 * **A merged-away record's id redirects here to the record that absorbed it**
 * (#96, ADR-0006). §44's merge keeps the withdrawn row whole and pointing at
 * the survivor, so an old resident code or a year-old bookmark still names a
 * person; the route answers such an id with the survivor and this page sends
 * the browser there, so the address bar ends up naming the record that is
 * actually in circulation.
 *
 * **An archived record has a page here, which it did not before #97.**
 * `findResident` excluded the soft-deleted until Phase 7, so §52's archived
 * filter could list a resident whose name led nowhere. It opens to exactly the
 * readers who could already list it — the route's own scope predicate decides
 * that and nothing here widens it — and the three 404s below are unchanged.
 *
 * Three refusals answer 404, deliberately identically: a municipality without
 * the capability (§33), an id that names nothing, and an id that names a
 * resident of another municipality or of a barangay this actor's scope does
 * not reach (§15, §79, CODING_STANDARDS 7.2). §79's whole requirement is that
 * the third is indistinguishable from the second, and the way to keep them so
 * is to give them one code path.
 */
export default async function ResidentPage({
  params,
}: PageProps<"/residents/[id]">) {
  const [{ id }, access] = await Promise.all([params, residentRegistryAccess()]);

  if (access === null) {
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's residents. Ask a municipal administrator if you need to."
      />
    );
  }

  // `no-store`, like `/reports`: ADR-0004's key covers the tenant, the actor's
  // role, their permissions and their scope — not the capability's state — so
  // an entry written while `resident_registry` was on would outlive the write
  // that turned it off and keep answering for a page that no longer exists.
  // The tag is still declared, so a later cached read of the same section is
  // invalidated by the registration that changed it.
  const result = await serverApiFetch<ResidentPayload>(`/api/residents/${id}`, {
    cache: "no-store",
    tags: ["residents"],
  });

  if (!result.ok) {
    if (result.error.code === "NOT_FOUND" || result.error.code === "FEATURE_DISABLED") {
      // The route's refusal for an unknown id, another municipality's id and a
      // barangay out of scope is one answer; the page repeats it as one 404
      // rather than as three different pages.
      notFound();
    }

    return (
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
        <ApiErrorAlert error={result.error} />
      </main>
    );
  }

  /*
    §44's merge, followed (#96, ADR-0006). The route answers a merged-away id
    with the *survivor*, so an answer whose id is not the id in the address is
    this page having been reached by a record that was absorbed into another —
    an old resident code on a form, or a bookmark from before the
    consolidation. The browser is sent to the survivor so that the address bar,
    a refresh and anything copied out of it name the record in circulation.

    A redirect and not a banner rendered here: the record the person is looking
    for *is* the survivor, and §53's whole promise is that the old id keeps
    resolving to the person it was always about rather than to a page about
    bookkeeping. `redirect` throws, so nothing below runs.

    It cannot loop. A survivor is in circulation by the time a merge names it,
    and the route already followed the whole chain — so the record it answered
    with has no pointer of its own left to follow.
  */
  if (result.data.id !== id) {
    redirect(`/residents/${result.data.id}`);
  }

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      {/*
        Back to §50's registry, which is the page this one is almost always
        reached from (#77). A plain link and not a breadcrumb: the application
        has no navigation chrome yet, and one link where a person needs one is
        not the place to invent some.
      */}
      <Link
        href="/residents"
        className="text-sm text-muted-foreground hover:underline"
      >
        ← All residents
      </Link>
      <ResidentDetail
        resident={result.data}
        mayEdit={access.mayEdit}
        mayArchive={access.mayArchive}
        mayRestore={access.mayRestore}
      />
    </main>
  );
}
