import { toast } from "sonner";

import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * A failed `/api/*` call, reported the one way every screen reports one: the
 * contract's plain-language message, and the correlation id to quote when
 * asking about it (PRD §85, §86, CODING_STANDARDS 7.1, 7.3).
 *
 * Here rather than beside one feature's screens because the second feature to
 * need it copied it, and two copies of §85's presentation is how one of them
 * comes to show a code or a status instead. `ApiErrorAlert` is the same
 * contract rendered in place, for a server-rendered read that failed before
 * anything was on screen; this is the toast for a write the user just asked
 * for.
 *
 * Not a `"use client"` module itself: it is imported *by* client components,
 * and `sonner`'s `toast` is a function call rather than a component boundary.
 */
export function reportApiFailure(error: ApiErrorPayload): void {
  toast.error(error.message, { description: `Reference ${error.correlationId}` });
}
