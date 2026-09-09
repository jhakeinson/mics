import { toast } from "sonner";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import type { ApiResult } from "@/lib/api/result";

/**
 * What a provisioning call is reported as, in one place, because a create and
 * a retry have the same three outcomes (ADR-0005): the request failed, the
 * municipality is `ACTIVE`, or it exists and is not finished.
 *
 * Returns the municipality on success so the caller can put it in the list,
 * and `null` when there is nothing to put there — which is also the caller's
 * signal to leave the form as the user typed it.
 */
export function reportProvisioningOutcome(
  result: ApiResult<MunicipalityPayload>,
  /** What to do about a row that came back `PROVISIONING`. */
  unfinishedAdvice: string,
): MunicipalityPayload | null {
  if (!result.ok) {
    reportApiFailure(result.error);

    return null;
  }

  if (result.data.status === "ACTIVE") {
    toast.success(`${result.data.name} is active.`);
  } else {
    toast.warning(`${result.data.name} is not finished.`, {
      description: unfinishedAdvice,
    });
  }

  return result.data;
}
