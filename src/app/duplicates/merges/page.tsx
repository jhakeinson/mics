import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { DuplicateQueuePayload } from "@/app/api/duplicates/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { Button } from "@/components/ui/button";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

import { duplicateReviewAccess } from "../access";
import { DuplicateCandidateCard } from "../candidate-card";
import { duplicateQueueParams } from "../query";
import { DuplicateQueuePagination } from "../queue-pagination";

export const metadata: Metadata = {
  title: "Duplicates to merge",
  description: "Confirmed duplicates waiting to be consolidated.",
};

/** The address this screen's own window is applied to — its links and its
 * pagination. */
const MERGES_PATH = "/duplicates/merges";

/** The route it reads, which is a different path and not this one with a
 * prefix: a page that fetched its own address would re-enter itself. */
const MERGES_API_PATH = "/api/duplicates/merges";

/**
 * The consolidations still to do (PRD §44, §53, §33, §82; ADR-0006; #96) —
 * pairs a reviewer has confirmed are one person, waiting for somebody to
 * choose which record survives.
 *
 * **A second screen and not a tab on §44's queue**, which is #95's own
 * reasoning: the two lists are different work behind different permissions.
 * Confirming takes a pair off the review queue, so without this screen a pair
 * confirmed yesterday by a barangay employee — who may not merge — would be
 * reachable only by an administrator who happened to know its id.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/duplicates/merges` as the signed-in user, so §21.3's
 * `org:duplicate:merge`, §22.1's scope and §33's gate governing that route
 * govern this page too (ADR-0001's amendment). The pairs on it are the route's
 * answer: a barangay administrator sees the pairs wholly inside their
 * barangay and a municipal administrator every one of the tenant's, including
 * the cross-barangay pair only they can act on.
 *
 * Two refusals, and they are not the same. A municipality without
 * `duplicate_detection` has no page here at all — the 404, as on the queue
 * (§33, ADR-0013) — and a caller who may read the queue but not merge is told
 * so, because they have a page they *can* use and this is a statement about
 * which of the two they are on.
 */
export default async function DuplicateMergesPage({
  searchParams,
}: PageProps<"/duplicates/merges">) {
  const [access, params] = await Promise.all([
    duplicateReviewAccess(),
    searchParams,
  ]);

  if (access === null) {
    notFound();
  }

  if (!access.mayMerge) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot merge this municipality's duplicate records. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = duplicateQueueQuery.parse(params);

  // `no-store` and no section tag, for the queue's reason: ADR-0004's key does
  // not cover the capability's state, so an entry written while
  // `duplicate_detection` was on would outlive the write that turned it off.
  const merges = await serverApiFetch<DuplicateQueuePayload>(
    `${MERGES_API_PATH}${duplicateQueueParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">
          Duplicates to merge
        </h1>
        <p className="text-muted-foreground">
          {/*
            What merging does and what it does not, said before anybody opens
            one: ADR-0006's decision is the thing an administrator cannot see
            from the button, and "the other record is deleted" is what they
            will assume if nobody tells them otherwise (§53).
          */}
          Pairs a reviewer has confirmed are one person. Merging keeps one
          record and consolidates the other into it — the consolidated record is
          not deleted, and its resident code still leads here.
        </p>
        <Link href="/duplicates" className="text-sm underline">
          Back to duplicate review
        </Link>
      </header>

      {merges.ok ? (
        <>
          {merges.data.candidates.length === 0 ? (
            <p className="text-muted-foreground">
              {merges.data.total === 0 ? (
                "Nothing is waiting to be merged. Pairs appear here when a reviewer confirms they are the same person."
              ) : (
                <>
                  There is nothing on this page.{" "}
                  <Link
                    href={`${MERGES_PATH}${duplicateQueueParams({ ...query, offset: 0 })}`}
                    className="underline"
                  >
                    Go to the first page
                  </Link>
                  .
                </>
              )}
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              {merges.data.candidates.map((candidate) => (
                <DuplicateCandidateCard
                  key={candidate.id}
                  candidate={candidate}
                  actions={
                    /*
                      A link and not a button that merges. §53's merge needs a
                      choice per contested field and a choice of survivor, so
                      there is nothing a one-press control on a card could send
                      that would not be the system deciding — which is the one
                      thing this ticket forbids (ADR-0006).
                    */
                    <Button asChild>
                      <Link href={`/duplicates/${candidate.id}/merge`}>
                        Review and merge
                      </Link>
                    </Button>
                  }
                />
              ))}
            </div>
          )}
          {merges.data.total > 0 ? (
            <DuplicateQueuePagination
              query={{ ...query, limit: merges.data.limit, offset: merges.data.offset }}
              total={merges.data.total}
              shown={merges.data.candidates.length}
              label="Outstanding merge pages"
              href={MERGES_PATH}
            />
          ) : null}
        </>
      ) : (
        <ApiErrorAlert error={merges.error} />
      )}
    </main>
  );
}
