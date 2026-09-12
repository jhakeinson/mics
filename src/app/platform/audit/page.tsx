import type { Metadata } from "next";
import Link from "next/link";

import type { AuditTrailPayload } from "@/app/api/audit-logs/payload";
// Ticket 106's two, reused rather than copied. Both are pure of any tenant: the
// pagination takes its `label` and `href` as parameters — that file says it
// took them for this ticket — and the query builder imports nothing but the
// window's contract. A second copy would be a second place for the two viewers
// to start paging differently, and ticket 107's filters reach this screen by being
// written into that one function.
import { auditTrailParams } from "@/app/audit/query";
import { AuditTrailPagination } from "@/app/audit/trail-pagination";
import { AuditEntryList } from "@/components/audit/audit-entry-list";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { auditTrailQuery } from "@/modules/audit/list-contract";

import { platformAuditViewerAccess } from "./access";

export const metadata: Metadata = {
  title: "Platform audit trail",
  description: "Everything recorded about the platform itself, newest first.",
};

const TRAIL_LABEL = "Platform audit entries";
const TRAIL_PATH = "/platform/audit";

/**
 * §46's platform viewer (PRD §37, §46, §21.4, §82; ticket 108) — the trail for the
 * events that belong to no municipality, and so appear in no tenant's viewer.
 *
 * `/platform/municipalities` and `/platform/feature-flags` are where these
 * events are *made*; this is where they are read back. Until it existed,
 * creating a municipality, editing or archiving one, and changing a flag's
 * platform-wide default were audited into a table with no reader: `actorScoped`
 * compares `municipality_id` to a tenant's id, so a row carrying none is in
 * nobody's trail.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/platform/audit` as the signed-in user, so §21.4's check governs the page
 * exactly as it governs the route and there is no privileged internal path
 * beside it (ADR-0001's amendment). In particular **the row set is the route's
 * answer** — the entries here are the ones with no municipality because the
 * repository's predicate said so, not because anything on this page filtered
 * what arrived.
 *
 * **What is deliberately not here.** A platform subdomain assignment is a
 * platform administrator's write and is read in the *municipality's* own viewer,
 * not this one: the writer records the municipality the hostname was given to,
 * because the assignment happened to an existing tenant and a domain is
 * tenant-owned (ticket 29, `@/modules/domains/assignment`). The municipality that
 * received its address is the party entitled to a record of who gave it, and
 * reaching that entry from here would take the record away from it. It is not an
 * omission to be repaired.
 *
 * Everything else is `/audit`'s, and reusing that screen's two pure pieces is
 * how it stays that way: the window is parsed from the URL and passed to the API
 * unchanged (the address is the state, CODING_STANDARDS 6.5), the query does the
 * paging (4.7), and the parse cannot fail — every field carries its own fallback
 * — so a stale link yields the first page rather than an error boundary (2.1).
 *
 * **The markup below is not shared with `/audit`, and that was weighed.** The
 * two bodies have the same shape — entries or an empty state, then the pager —
 * and every sentence in them differs, because what "nothing yet" means differs:
 * a municipality that has recorded nothing is not a platform with no
 * municipalities on it. Extracting the shape would buy one deduplication and pay
 * for it in a prop per sentence, which is the trade
 * `src/app/audit/trail-pagination.tsx` already declines against §44's queue.
 * What is shared is what a reader sees of an *entry* (`@/components/audit`) and
 * the address a window is spelled at (`@/app/audit/query`) — the two places the
 * two trails must not be allowed to drift.
 *
 * There is no navigation shell yet (ticket 45), so this page is reached by its address
 * like every other one here.
 */
export default async function PlatformAuditTrailPage({
  searchParams,
}: PageProps<"/platform/audit">) {
  const [readable, params] = await Promise.all([platformAuditViewerAccess(), searchParams]);

  if (!readable) {
    /*
      An organization member lands here, a municipal administrator included, and
      so does a signed-in user with no platform grant at all. Both are told the
      same thing, and it names nothing behind it: which municipalities exist,
      what the trail holds, and whether the reader failed the tenant check or the
      grant are all absent from the sentence (§15, §21.4,
      CODING_STANDARDS 7.2). No trail, no pager and no markup for either is sent
      — and `/api/platform/audit` refuses them independently either way (§63,
      CODING_STANDARDS 1.6).
    */
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read the platform's audit trail. Ask a platform administrator if you need to."
      />
    );
  }

  const query = auditTrailQuery.parse(params);

  // `no-store`, like the municipality viewer's: ADR-0004's key covers the
  // reader's identity and not the state of the trail, and the trail grows on
  // every platform write, so a cached page is wrong as soon as anybody does
  // anything.
  const trail = await serverApiFetch<AuditTrailPayload>(
    `/api/platform/audit${auditTrailParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Platform audit trail</h1>
        <p className="text-muted-foreground">
          {/*
            What this trail is *not* is the thing a reader arriving from a
            municipality's own viewer needs told: these are the events that
            belong to no municipality, so nothing here is about one tenant's
            records, and a change made to one municipality's configuration is
            read in that municipality's trail.
          */}
          Municipalities created, edited and archived, and every change to a
          capability&rsquo;s platform-wide default — newest first. Events that
          belong to one municipality are in that municipality&rsquo;s own trail.
        </p>
      </header>

      {trail.ok ? (
        <>
          {trail.data.entries.length === 0 ? (
            <p className="text-muted-foreground">
              {trail.data.total === 0 ? (
                /*
                  A real state and not an error: a platform with one seeded
                  municipality and no flag rollout yet has recorded nothing.
                */
                "Nothing has been recorded yet. Entries appear here as municipalities are registered and capabilities are rolled out."
              ) : (
                // A window past the end, which an old link produces. The way out
                // is an address, like everything else on this page.
                <>
                  There is nothing on this page of the trail.{" "}
                  <Link
                    href={`${TRAIL_PATH}${auditTrailParams({ ...query, offset: 0 })}`}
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
            Omitted outright when nothing is recorded at all — the paragraph
            above has already said so. With any history it is always rendered,
            including on a window past the end, which has a Newer link.
          */}
          {trail.data.total > 0 ? (
            <AuditTrailPagination
              query={{ ...query, limit: trail.data.limit, offset: trail.data.offset }}
              total={trail.data.total}
              shown={trail.data.entries.length}
              label="Platform audit trail pages"
              href={TRAIL_PATH}
            />
          ) : null}
        </>
      ) : (
        <ApiErrorAlert error={trail.error} />
      )}
    </main>
  );
}
