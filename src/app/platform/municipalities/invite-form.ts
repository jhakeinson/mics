import { serverFieldMessages } from "@/components/failure/field-errors";
// §56's own invitation form, reused rather than restated (#68). The two
// surfaces send the same three things — `inviteUserInput` is one contract —
// and a second `inviteSubmission` would be the copy that stopped clearing a
// barangay when the role changed. This file is pure and imports only the pure
// half of that one, so nothing of §56's screen follows it here.
import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteSubmission,
  type InviteFormValues,
} from "@/app/settings/users/invite-form";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * §21.4's invitation form without the form (PRD §56.1, §85; #68).
 *
 * Everything the municipal one decides, plus one input it does not have: the
 * municipality. It is not a control here either — the platform administrator
 * picks it by choosing a row in the register, so it arrives from the row rather
 * than from a select — but it *is* a thing the server refuses on, and those
 * refusals have to be shown somewhere the actor can act on.
 *
 * So `municipalityId` joins the field set, and the dialog renders its message
 * as a message about the municipality it was opened for. The alternative is
 * §85's toast, which would flatten four different sentences — archived, no
 * organization, no hostname — into the contract's generic "the values sent
 * could not be accepted", losing the one thing the refusal was for: which
 * operator action fixes it.
 */

export { EMPTY_INVITE_VALUES, INVITE_ROLE_OPTIONS, inviteSubmission };
export type { InviteFormValues };

/**
 * The inputs a platform invitation's refusal can be about (§85, ADR-0015).
 *
 * `INVITE_USER_FIELDS` plus `municipalityId`, spelled out rather than derived,
 * because it is the request body's own vocabulary in one case and the path's in
 * the other — and a key from a newer deployment is untrusted input either way
 * (CODING_STANDARDS 2.1).
 */
export const PLATFORM_INVITE_FIELDS = [
  "municipalityId",
  "emailAddress",
  "barangayId",
] as const;

export type PlatformInviteField = (typeof PLATFORM_INVITE_FIELDS)[number];

const FIELD_SET: ReadonlySet<string> = new Set(PLATFORM_INVITE_FIELDS);

function isPlatformInviteField(value: string): value is PlatformInviteField {
  return FIELD_SET.has(value);
}

export type PlatformInviteFieldErrors = Partial<Record<PlatformInviteField, string>> & {
  /** The browser's own parse blames the role; the server never does. */
  role?: string;
};

/**
 * The server's field-level answer, or `null` when it blamed no input this form
 * owns — in which case §85's toast is where it goes.
 */
export function platformInviteFieldErrors(
  error: ApiErrorPayload,
): PlatformInviteFieldErrors | null {
  return serverFieldMessages(error, isPlatformInviteField);
}
