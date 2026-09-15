import { SCOPE_KEY_PARAM } from "@/lib/api/scope-key";
import { Button } from "@/components/ui/button";
import type { ResidentListQuery } from "@/modules/residents/list-contract";

import { residentListSearchParams } from "./query";

/**
 * §54's control: *Export CSV*, carrying the address the reader is looking at
 * (PRD §50.1, §54, §63; ticket 128).
 *
 * ## It is a link, and that is the whole design
 *
 * Everything that decides which residents end up in the file is already in the
 * address — §52's filters, §51's term, §50's order — because §50.1 put it
 * there and `residentListSearchParams` is what `residentListParams` — the
 * function the page reads the list with — is itself built from
 * (CODING_STANDARDS 6.5). So the export is the *same address, a different
 * path*: whatever the reader can see in their location bar is what they are
 * about to download, which is the ticket's "exactly what they were looking at"
 * made visible rather than promised.
 *
 * A form or a client component would have had to reconstruct the query, and a
 * reconstruction is a second reading of the state that can disagree with the
 * first. There is nothing here to disagree with.
 *
 * `<a>` rather than `<Link>`: the target is a route handler that answers a file
 * and not a page, so there is no client-side navigation to make and nothing to
 * prefetch. `Content-Disposition: attachment` is what turns the navigation into
 * a download; the `download` attribute is deliberately not set, because it
 * would override the server's file name with the last segment of the path —
 * `export` — and §54 asks the name to identify the municipality, the export and
 * the day.
 *
 * ## The window is deliberately still in the address
 *
 * `residentListParams` writes `limit` and `offset` like every other link on this
 * screen, and the route ignores both: the file is the whole filtered set, not
 * the page in front of the reader (`streamResidentExport` argues why that cannot
 * widen anything). Stripping them here would be a second rule about the window,
 * kept in the browser, that the server does not enforce — and the server's is
 * the one that counts (CODING_STANDARDS 1.6).
 *
 * ## Which columns are in the file is not decided here either
 *
 * There is no column state anywhere in this file and no import that could reach
 * any: §50.1 keeps column visibility in `localStorage`, and
 * `./use-visible-columns.ts` has no path to an address. The file's columns are
 * §21.3's, derived on the server from what this reader may read
 * (`residentExportColumns`).
 *
 * ## The scope key is a prop, not a read
 *
 * ADR-0004's key is required of every read through `apiRoute`, and a browser
 * cannot compute it — the inputs are server-side. So the page mints one with
 * `currentScopeKey()` and hands it down, exactly as `serverApiFetch` mints its
 * own. That is safe because the key grants nothing: the handler recomputes it
 * from the hostname-resolved tenant and the Clerk session and refuses anything
 * else, so a borrowed or forged one is refused as an absent one is
 * (CODING_STANDARDS 1.1).
 *
 * A prop rather than a read of its own, so this component is synchronous and
 * holds no data access — the page already does its awaiting in one place, and a
 * component that suspends inside a header is one the surrounding markup has to
 * wait for. `null` renders nothing, which is the same nothing an unauthorized
 * reader gets and is a download the route would refuse anyway.
 *
 * ## Offering it is a courtesy
 *
 * Who sees this is `residentRegistryAccess().mayExport` — `org:report:export`
 * and the read's own pairing, so the screen cannot offer a download the route
 * refuses nor withhold one it would serve (CODING_STANDARDS 1.3). The refusal
 * is `requireResidentExporter`'s, on a direct call to the address, whatever
 * this component rendered (§63, CODING_STANDARDS 1.6).
 */
export function ResidentExportLink({
  query,
  scopeKey,
}: {
  query: ResidentListQuery;
  scopeKey: string | null;
}) {
  if (scopeKey === null) {
    return null;
  }

  const params = residentListSearchParams(query);

  params.set(SCOPE_KEY_PARAM, scopeKey);

  return (
    <Button asChild variant="outline">
      <a href={`/api/residents/export?${params.toString()}`}>Export CSV</a>
    </Button>
  );
}
