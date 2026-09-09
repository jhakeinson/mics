import { toast } from "sonner";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
import type { ApiResult } from "@/lib/api/result";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * A failed call, reported the one way every screen here reports one: the
 * contract's plain-language message, and the correlation id to quote when
 * asking about it (§85, §86, CODING_STANDARDS 7.1, 7.3).
 */
export function reportApiFailure(error: ApiErrorPayload): void {
  toast.error(error.message, { description: `Reference ${error.correlationId}` });
}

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
