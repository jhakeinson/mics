import { toast } from "sonner";

import type { FeatureFlagWritePayload } from "@/app/api/platform/feature-flags/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { apiFetch } from "@/lib/api/fetch";
import type { WriteFeatureFlagInput } from "@/modules/feature-flags/contract";

/**
 * One platform flag write, reported and answered (PRD §36, §37, §85).
 *
 * Shared by the index's global-default toggle and the rollout view's override
 * and configuration edits, because all three are the same request at a
 * different URL: §29's layer is which route matched, never anything in the
 * body (CODING_STANDARDS 1.1's discipline one level up).
 *
 * `@/modules/feature-flags/contract` and not the module barrel: the barrel
 * re-exports the repository and would pull `pg` into the browser bundle
 * (CODING_STANDARDS 6.6, `tests/unit/client-server-boundary.test.ts`). The
 * contract is pure zod, so a screen can name the shape it posts.
 *
 * Returns whether the write landed rather than the row it answered with. The
 * caller's next move is to re-render from the server, not to patch a list:
 * turning a global default off changes the answer for every municipality that
 * was inheriting it, and a browser recomputing that would be reimplementing
 * §29's layering next to the server that already did it.
 */
export async function applyFeatureFlagWrite(
  path: string,
  body: WriteFeatureFlagInput,
  /** What landed, in the administrator's terms. One sentence. */
  succeeded: string,
): Promise<boolean> {
  const result = await apiFetch<FeatureFlagWritePayload>(path, {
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
