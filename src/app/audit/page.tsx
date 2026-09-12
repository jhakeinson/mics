import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { AuditTrailPayload } from "@/app/api/audit-logs/payload";
import { AuditEntryList } from "@/components/audit/audit-entry-list";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { auditTrailQuery } from "@/modules/audit/list-contract";

import { auditViewerAccess } from "./access";
import { auditTrailParams } from "./query";
import { AuditTrailPagination } from "./trail-pagination";

export const metadata: Metadata = {
  title: "Audit trail",
  description: "Everything recorded in this municipality, newest first.",
};

const TRAIL_LABEL = "Audit entries";

/**
 * §46's viewer (PRD §46, §22.1, §33, §63, §82; ticket 106) — an investigation that
 * does not start from a record.
 *
 * Everything else that reads the trail starts from something: a resident's own
 * history (ticket 105) starts from the resident. This starts from nothing, which is
 * the point — an administrator asking *what has been happening here* has no id
 * to look up, and until this page the only way to find §40's thresholds move
 * that turned a hundred residents into senior citizens was to already suspect
 * it.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/audit-logs` as the signed-in user, so the §21.3 permission and the
 * §22.1 scope governing that route govern this page too, and there is no
 * privileged internal path beside it (ADR-0001's amendment). In particular
 * **the row set is the route's answer**: a barangay administrator's viewer
 * holds their barangay's entries because the repository's predicate said so,
 * not because anything here filtered what arrived — and another municipality's
 * entries are simply not in it, which is the same answer as an id that names
 * no row (§15, §61, §79, CODING_STANDARDS 1.2, 7.2).
 *
 * The window is parsed from the URL and passed on to the API unchanged, which
 * is what keeps it in one place: the address is the state (§50.1,
 * CODING_STANDARDS 6.5) and the query does the paging (4.7). The parse cannot
 * fail — every field of the contract carries its own fallback — so a
 * hand-edited or stale link yields the first page rather than an error boundary
 * (2.1), and the route parses the same schema again for itself.
 *
 * There is no navigation shell yet (#45), so this page is reached by its
 * address like every other one here.
 */
export default async function AuditTrailPage({ searchParams }: PageProps<"/audit">) {
  const [access, params] = await Promise.all([auditViewerAccess(), searchParams]);

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which hostname decided it is in the log, not on
    // the page.
    notFound();
  }

  if (!access.readable) {
    /*
      A barangay employee lands here: §21.3 gives them no `org:audit:read`, and
      they are told so rather than shown a viewer whose every read the endpoint
      refuses. No trail, no pager and no markup for either is sent — hiding is
      the UX half, and `/api/audit-logs` refuses them independently either way
      (§63, CODING_STANDARDS 1.6).
    */
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's audit trail. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = auditTrailQuery.parse(params);

  // `no-store`, like the registry's: ADR-0004's key covers the tenant, the
  // actor's role, their permissions and their scope — not the state of the
  // trail — and the trail grows on every mutation in the municipality, so a
  // cached page is a page that is wrong as soon as anybody does anything.
  const trail = await serverApiFetch<AuditTrailPayload>(
    `/api/audit-logs${auditTrailParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Audit trail</h1>
        <p className="text-muted-foreground">
          {/*
            What this reader is looking at is not spelled out by scope, for the
            registry's and the queue's reason: a barangay administrator sees
            their own barangay's entries and a municipal reader sees the
            municipality's, because the query said so (§22.1) — and a sentence
            here would have to guess which.

            What *is* spelled out is that the trail is everything, because that
            is the thing a reader arriving from `/reports` cannot see: this is
            not a longer list of resident edits.
          */}
          Everything recorded in this municipality — records, staff, settings and
          the rest — newest first.
        </p>
      </header>

      {trail.ok ? (
        <>
          {trail.data.entries.length === 0 ? (
            <p className="text-muted-foreground">
              {trail.data.total === 0 ? (
                /*
                  An empty trail is a real state and not an error: a
                  municipality on its first day has one, and so does a barangay
                  administrator whose barangay has recorded nothing yet.
                */
                "Nothing has been recorded yet. Entries appear here as your staff register, correct and administer records."
              ) : (
                // A window past the end, which an old link produces. The way
                // out is an address, like everything else on this page.
                <>
                  There is nothing on this page of the trail.{" "}
                  <Link
                    href={`/audit${auditTrailParams({ ...query, offset: 0 })}`}
                    className="underline"
                  >
                    Go to the first page
                  </Link>
                  .
                </>
              )}
            </p>
          ) : (
            <AuditEntryList entries={trail.data.entries} label={TRAIL_LABEL} />
          )}
          {/*
            Omitted outright when there is nothing recorded at all: the
            paragraph above has already said so, and a nav whose only content is
            a second sentence saying the same thing is the screen repeating
            itself. With any history it is always rendered, including on a
            window past the end — that page has a Newer link, which is the way
            back.
          */}
          {trail.data.total > 0 ? (
            <AuditTrailPagination
              query={{ ...query, limit: trail.data.limit, offset: trail.data.offset }}
              total={trail.data.total}
              shown={trail.data.entries.length}
              label="Audit trail pages"
              href="/audit"
            />
          ) : null}
        </>
      ) : (
        <ApiErrorAlert error={trail.error} />
      )}
    </main>
  );
}
