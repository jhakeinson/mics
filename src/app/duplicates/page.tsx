import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { DuplicateQueuePayload } from "@/app/api/duplicates/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

import { duplicateReviewAccess } from "./access";
import { DuplicateCandidateCard } from "./candidate-card";
import { DuplicateDecisionActions } from "./decision-actions";
import { duplicateQueueParams } from "./query";
import { DuplicateQueuePagination } from "./queue-pagination";

export const metadata: Metadata = {
  title: "Duplicate review",
  description: "Possible duplicate records waiting for a decision.",
};

/**
 * §44's review queue (PRD §41, §42, §44, §33, §82; #95) — the pairs nobody
 * could settle at the counter, highest score first, each with the two records
 * and the reasons they matched.
 *
 * A server component that queries nothing of its own: it reads `/api/duplicates`
 * as the signed-in user, so the §21.3 permission, the §22.1 scope and the §33
 * gate governing that route govern this page too, and there is no privileged
 * internal path beside it (ADR-0001's amendment). In particular **the candidate
 * set is the route's answer**: a barangay employee's queue holds the pairs
 * wholly inside their barangay, and a municipality-wide reader's holds every
 * pending pair including the cross-barangay ones, because the repository's
 * predicate said so and not because anything here filtered what arrived (§22.1,
 * §61, CODING_STANDARDS 1.2).
 *
 * **What reaches this screen is what the clerk could not decide.** #92 settles
 * a pair wholly inside one barangay at registration, so what is left `PENDING`
 * is the pairs reaching across barangays — §7's story 18's duplicate, which
 * arrives here rather than being dismissed by somebody who could only see half
 * of it — and everything the edit path raises (#94).
 *
 * A municipality without `duplicate_detection` has no page here at all: the 404
 * is what a URL naming a page that does not exist answers, so a capability the
 * tenant does not have reads as one that does not exist rather than as an empty
 * backlog (§33, ADR-0013). The gate is asked before the permissions here and
 * after them in the route handlers, and both orders are deliberate — see
 * `./access.ts`.
 *
 * The window is parsed from the URL and passed on to the API unchanged, which
 * is what keeps it in one place: the address is the state (§50.1,
 * CODING_STANDARDS 6.5) and the query does the work (4.7). The parse cannot
 * fail — every field of the contract carries its own fallback — so a
 * hand-edited parameter yields the first page rather than an error boundary
 * (2.1), and the route parses the same schema again for itself.
 */
export default async function DuplicateReviewPage({
  searchParams,
}: PageProps<"/duplicates">) {
  const [access, params] = await Promise.all([
    duplicateReviewAccess(),
    searchParams,
  ]);

  if (access === null) {
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's duplicate candidates. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = duplicateQueueQuery.parse(params);

  // `no-store`, like the registry: ADR-0004's key covers the tenant, the
  // actor's role, their permissions and their scope — not the capability's
  // state — so an entry written while `duplicate_detection` was on would
  // outlive the write that turned it off. No section tag either, because an
  // uncached read is not something a later decision has to invalidate.
  const queue = await serverApiFetch<DuplicateQueuePayload>(
    `/api/duplicates${duplicateQueueParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">
          Duplicate review
        </h1>
        <p className="text-muted-foreground">
          {/*
            What the reader is looking at is not spelled out by scope, for the
            registry's reason: a barangay actor sees their own barangay's pairs
            and a municipal reader sees the municipality's, because the query
            said so (§22.1) — and each card names both records' barangays, from
            the records themselves rather than from a sentence that would have
            to guess.

            What *is* spelled out is that a decision is not a merge, because
            that is the thing a reviewer cannot see from the buttons and would
            otherwise have to find out by pressing one (§53).
          */}
          Records that may be the same person, worst first. Confirming a
          duplicate records the judgement and takes the pair off this list; it
          does not merge the two records.
        </p>
        {/*
          Where a confirmed pair goes, offered only to somebody who can act on
          it (§21.3's `org:duplicate:merge`; #96). It is the answer to the
          question the sentence above raises: a reviewer told that confirming
          does not merge will ask who does and where, and without this link a
          pair confirmed yesterday is reachable only by an administrator who
          happens to know its id.
        */}
        {access.mayMerge ? (
          <Link href="/duplicates/merges" className="text-sm underline">
            Confirmed duplicates waiting to be merged
          </Link>
        ) : null}
      </header>

      {queue.ok ? (
        <>
          {queue.data.candidates.length === 0 ? (
            <p className="text-muted-foreground">
              {queue.data.total === 0 ? (
                /*
                  An empty queue is the good state and says so, rather than
                  reading as something having gone wrong. It is also the state
                  a municipality that has just switched the capability on is in,
                  which is why it says what would put something here.
                */
                "Nothing is waiting for review. New possible duplicates appear here when a record is registered or corrected."
              ) : (
                // A window past the end of the queue, which an old link or a
                // colleague clearing the backlog produces. The way out is an
                // address, like everything else on this page.
                <>
                  There is nothing on this page of the queue.{" "}
                  <Link
                    href={`/duplicates${duplicateQueueParams({ ...query, offset: 0 })}`}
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
              {queue.data.candidates.map((candidate) => (
                <DuplicateCandidateCard
                  key={candidate.id}
                  candidate={candidate}
                  actions={
                    access.mayReview ? (
                      <DuplicateDecisionActions candidate={candidate} />
                    ) : undefined
                  }
                />
              ))}
            </div>
          )}
          {/*
            Omitted outright when there is no backlog at all: the paragraph
            above has already said so, and a nav whose only content is a second
            sentence saying the same thing is the screen repeating itself. With
            work on the queue it is always rendered, including on a window past
            the end — that page has a Previous link, which is the way back.
          */}
          {queue.data.total > 0 ? (
            <DuplicateQueuePagination
              query={{ ...query, limit: queue.data.limit, offset: queue.data.offset }}
              total={queue.data.total}
              shown={queue.data.candidates.length}
              label="Review queue pages"
              href="/duplicates"
            />
          ) : null}
        </>
      ) : (
        <ApiErrorAlert error={queue.error} />
      )}
    </main>
  );
}
