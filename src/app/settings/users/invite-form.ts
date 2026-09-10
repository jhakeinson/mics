import type { ZodError } from "zod";

import { serverFieldMessages } from "@/components/failure/field-errors";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";
import type { ApiErrorPayload } from "@/lib/errors/contract";
import {
  barangayApplies,
  inviteUserInput,
  isInviteUserField,
  UNASSIGNED_BARANGAY,
  type InviteUserInput,
} from "@/modules/users/contract";

import { ROLE_LABELS } from "./labels";

/**
 * §56.1's invitation form without the form: what the inputs hold, what the
 * route is sent, and where a refusal is shown (PRD §56.1, §85; #65).
 *
 * Pure and separate from `invite-dialog.tsx` for `@/app/settings/branding/form`'s
 * reason: turning what the administrator typed into the request, and turning
 * the refusal back into a message on the input that caused it, are the two
 * things a form actually decides — and both are arithmetic rather than a click.
 * The dialog keeps the state and renders; this file answers the questions.
 *
 * It imports the shared contract and nothing else, so the `"use client"` dialog
 * can use it without pulling the repository or the database driver into the
 * browser bundle (CODING_STANDARDS 6.6).
 */

export type InviteFormValues = {
  emailAddress: string;
  role: string;
  /**
   * The picker's own value, which is a string and not a nullable id:
   * `UNASSIGNED_BARANGAY` is what "no barangay" is spelled as, because a Radix
   * select has no null (§56.1's assignment dialog spells it the same way).
   *
   * `inviteSubmission` turns it into the contract's `string | null`, and turns
   * it into null for a municipality-wide role whatever the picker last held.
   */
  barangayId: string;
};

/**
 * The roles the form offers, which is §21.2's closed set and nothing else.
 *
 * Derived from `ORGANIZATION_ROLES` rather than listed, so the options and the
 * contract cannot disagree: a role the select offered but `inviteUserInput`
 * refused would be a choice the route rejects, and one it refused to offer
 * would be a role §21.3 says this administrator may invite and this build
 * hides. There is no fifth entry to add here — adding one means adding it to
 * §21.2 and to Clerk (§16.4).
 *
 * Here rather than inline in the dialog because it is the acceptance criterion
 * ("the role select is §21.2's closed set and nothing else"), and a list built
 * inside a Radix dialog is only assertable by opening one.
 */
export const INVITE_ROLE_OPTIONS: readonly { value: OrganizationRole; label: string }[] =
  ORGANIZATION_ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }));

/**
 * The empty form. The role starts unchosen rather than defaulted, deliberately:
 * a pre-selected role is a decision the form made and the administrator did not
 * notice making, and §21.2's roles differ in what they reach.
 */
export const EMPTY_INVITE_VALUES: InviteFormValues = {
  emailAddress: "",
  role: "",
  // Unchosen, and it stays legal to send it that way: the invitee then arrives
  // scoped to nothing, which is §56.1's own default and no access at all
  // (CODING_STANDARDS 1.4). A pre-selected barangay would be this form choosing
  // somebody's scope for them.
  barangayId: UNASSIGNED_BARANGAY,
};

/**
 * A message per input, keyed by the form's own controls.
 *
 * Wider than `INVITE_USER_FIELDS`, deliberately: the server has no refusal that
 * blames the role — a role the closed list rejects is a `ZodError` with no
 * field — but the browser's own parse does, and an unchosen role is a message
 * that belongs on the role control (§85).
 */
export type InviteFieldErrors = Partial<Record<keyof InviteFormValues, string>>;

/**
 * A zod failure as one message per input.
 *
 * An issue with no field path belongs to no input and has nowhere to be shown.
 * The route parses the same schema again, so this is a courtesy and not the
 * check (§63, CODING_STANDARDS 1.6).
 */
function fieldMessages(error: ZodError): InviteFieldErrors {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

export type InviteSubmission =
  | { readonly ok: true; readonly data: InviteUserInput }
  | { readonly ok: false; readonly errors: InviteFieldErrors };

/**
 * What the form sends, or what it says instead.
 *
 * The contract's own parse rather than a second reading of it: the address is
 * trimmed and lowercased here exactly as the route lowercases it, which is what
 * makes "already invited" compare two spellings of one mailbox as one string
 * (§56.1's `invitedEmailAddress`). A form that sent the raw input would be the
 * copy that drifts (CODING_STANDARDS 2.4).
 */
export function inviteSubmission(values: InviteFormValues): InviteSubmission {
  const parsed = inviteUserInput.safeParse({
    ...values,
    barangayId: chosenBarangay(values),
  });

  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, errors: fieldMessages(parsed.error) };
}

/**
 * The barangay the form is actually sending, which is not always the one the
 * picker holds.
 *
 * Null for `UNASSIGNED_BARANGAY`, which is the choice to leave the scope for
 * later, and null for a municipality-wide role however the picker was left: the
 * role covers every barangay already, so a value beside it means nothing and the
 * route refuses one (`barangayApplies`, §22.1). Cleared here rather than only
 * disabled in the dialog, because a role changed *after* a barangay was picked
 * would otherwise send a stale choice the administrator can no longer see.
 */
function chosenBarangay(values: InviteFormValues): string | null {
  return barangayApplies(values.role) && values.barangayId !== UNASSIGNED_BARANGAY
    ? values.barangayId
    : null;
}

/**
 * The server's field-level answer, as messages on this form's inputs, or `null`
 * when the refusal blamed no input this form owns (§85, ADR-0015).
 *
 * This is the half of validation the browser cannot do for itself. It parses
 * the same contract the route parses, so the only refusals left are the ones
 * that took a look at something the browser cannot see. Two looked at Clerk —
 * an address that is already a member of this municipality, and one that
 * already has an invitation waiting — and the rest looked at the barangays
 * table: an id that is not this municipality's, and one whose barangay has been
 * deactivated (#66). Each belongs on the control that produced it rather than
 * in a page-level alert nobody can act on.
 *
 * The dropping of a field name this form does not own is
 * `@/components/failure/field-errors`'s, which is where every form's refusal is
 * put where the person who caused it can fix it.
 */
export function inviteFieldErrors(error: ApiErrorPayload): InviteFieldErrors | null {
  return serverFieldMessages(error, isInviteUserField);
}
