import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { DuplicateMergePayload } from "@/app/api/duplicates/merge-payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { Badge } from "@/components/ui/badge";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { duplicateReviewAccess } from "../../access";
import { DUPLICATE_SIGNAL_LABELS } from "../../labels";
import { DuplicateMergeForm } from "./merge-form";

export const metadata: Metadata = {
  title: "Merge duplicate records",
  description: "Consolidate two records that are the same person.",
};

/**
 * §53's merge, record by record and field by field (PRD §44, §53, §33, §73;
 * ADR-0006; #96).
 *
 * A server component that queries nothing of its own: it reads
 * `/api/duplicates/[id]/merge` as the signed-in user, so §21.3's
 * `org:duplicate:merge`, §22.1's scope and §33's gate governing that route
 * govern this page too (ADR-0001's amendment). In particular **both records
 * arrive whole** because that route decided a caller who may merge may see
 * what they are merging — nothing here widened anything, and nothing here
 * could narrow it usefully either (CODING_STANDARDS 1.6).
 *
 * Four refusals answer 404, deliberately identically: a municipality without
 * the capability (§33), an id that names nothing, an id naming another
 * municipality's candidate or a pair reaching outside this actor's barangay,
 * and a candidate that is not confirmed — including one already merged, which
 * is what a person pressing Back after a merge reaches. One code path, so the
 * fourth cannot be told from the second (§15, §79, CODING_STANDARDS 7.2).
 *
 * The reasons §42 recorded are printed above the comparison rather than left
 * to the queue. An administrator arriving here from a list has not necessarily
 * seen the card, and "the two agree on the date of birth and the address" is
 * the context in which choosing between two spellings of a surname makes
 * sense (§42).
 */
export default async function DuplicateMergePage({
  params,
}: PageProps<"/duplicates/[id]/merge">) {
  const [{ id }, access] = await Promise.all([params, duplicateReviewAccess()]);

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

  // `no-store`, like the queue: ADR-0004's key does not cover the capability's
  // state, and a comparison read from a cache is one an administrator could
  // act on after somebody else already had.
  const result = await serverApiFetch<DuplicateMergePayload>(
    `/api/duplicates/${id}/merge`,
    { cache: "no-store" },
  );

  if (!result.ok) {
    if (result.error.code === "NOT_FOUND" || result.error.code === "FEATURE_DISABLED") {
      notFound();
    }

    return (
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
        <ApiErrorAlert error={result.error} />
      </main>
    );
  }

  const merge = result.data;

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <Link
        href="/duplicates/merges"
        className="text-sm text-muted-foreground hover:underline"
      >
        ← Duplicates to merge
      </Link>

      <header className="flex flex-col gap-3">
        <h1 className="text-3xl font-semibold tracking-tight">
          Merge two records
        </h1>
        <p className="text-muted-foreground">
          A reviewer has confirmed these two records are the same person. Choose
          which record stays in the register, and which record each detail comes
          from where the two disagree.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">
            Score {merge.score} of a threshold of {merge.threshold}
          </Badge>
          {merge.signals.map((signal) => (
            <Badge key={signal.signal} variant="outline">
              {DUPLICATE_SIGNAL_LABELS[signal.signal]}
            </Badge>
          ))}
        </div>
      </header>

      <DuplicateMergeForm merge={merge} />
    </main>
  );
}
