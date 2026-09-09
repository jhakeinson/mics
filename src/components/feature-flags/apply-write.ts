import { toast } from "sonner";

import { reportApiFailure } from "@/components/failure/report-api-failure";
import { apiFetch } from "@/lib/api/fetch";

/**
 * One flag write, from either administration screen, reported and answered
 * (PRD §36, §37, §85).
 *
 * Shared by all four writes the two screens make — the platform-wide default,
 * one municipality's override, §28's configuration, and a municipality's own
 * adoption — because they are the same request at a different URL with a
 * different body. §29's layer, and which tenant is being written, is *which
 * route matched*: there is no municipality id in any of these bodies, and this
 * helper has no parameter that could put one there (CODING_STANDARDS 1.1, and
 * the same discipline one level up for the platform's own writes).
 *
 * The body is typed by the caller, which is the point: the platform's screens
 * post `writeFeatureFlagInput`'s shape and the tenant's posts
 * `delegatedFeatureFlagInput`'s, both parsed through the route's own contract
 * before they get here (CODING_STANDARDS 2.4 is still the route's check; this
 * is the honest request, 1.6).
 *
 * The response is read as narrowly as it is used: §37's action, and only to
 * quote it. Naming `FeatureFlagAuditAction` would mean importing it from
 * `@/modules/feature-flags/administration`, which imports the database — and
 * the union is not what makes this correct, since the string is interpolated
 * rather than switched on (CODING_STANDARDS 6.6).
 *
 * Returns whether the write landed rather than the row it answered with. The
 * caller's next move is to re-render from the server, not to patch a list:
 * turning a global default off changes the answer for every municipality that
 * was inheriting it, and a browser recomputing that would be reimplementing
 * §29's layering next to the server that already did it.
 */
export async function applyFlagWrite(
  path: string,
  body: object,
  /** What landed, in the administrator's terms. One sentence. */
  succeeded: string,
): Promise<boolean> {
  const result = await apiFetch<{ action: string }>(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!result.ok) {
    reportApiFailure(result.error);

    return false;
  }

  // The §37 action the write appended, so the administrator can find the row
  // in the audit trail they are about to be asked about it from (§46).
  toast.success(succeeded, { description: `Recorded as ${result.data.action}.` });

  return true;
}
