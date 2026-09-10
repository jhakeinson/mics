import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import type {
  InvitationRequest,
  IssuedInvitation,
  OrganizationInvitationIssuer,
} from "./clerk-invitations";

/**
 * §56.1, in one function: MICS never creates a user, so a colleague arrives by
 * being invited to the municipality's Clerk organization and setting their own
 * credentials. No password travels between two people, and no route brings a
 * user into existence — §21.3 declares `org:user:invite` and deliberately no
 * create permission.
 *
 * What the invitee can do between accepting and being assigned a barangay is
 * *nothing*, and none of it is decided here. The membership webhook (§16.3)
 * writes their mirror row with `barangay_id` null, `resolveScope` reads a
 * barangay-scoped role with no barangay as `null`, and `requireScope` refuses
 * on that (§22.1, CODING_STANDARDS 1.4). An unfinished setup is not a
 * privilege escalation because the absent scope denies rather than widens, and
 * this operation's part in that is to add nothing — it assigns no barangay and
 * writes no mirror row.
 *
 * Two systems, and no pretence that they are one. The invitation is Clerk's
 * and cannot be rolled back; the audit row is ours. See `inviteUser` for the
 * ordering that follows from it.
 */

/**
 * §46's entity type. Not `user`: there is no user yet, which is §56.1's whole
 * premise, and a trail saying otherwise would claim a row that appears only
 * when the invitee accepts. The action below is in §56's own vocabulary
 * ("Invite"), so "who let this person in" is one grep.
 */
export const USER_INVITATION_ENTITY_TYPE = "user_invitation";

/** §37's event name for this write. */
export const USER_INVITED = "user.invited";

/**
 * What §46 records about an invitation: the two things the actor chose, and
 * Clerk's id for the thing they created.
 *
 * The id is a *value* rather than the row's `entity_id`, and it has to be:
 * `audit_logs.entity_id` is a `uuid` referencing MICS's own rows (ADR-0003),
 * and an organization invitation has no MICS row — which is §56.1's premise,
 * not a gap. So the column stays null, as §46 allows for an event with no
 * single row behind it, and the identifier an operator would revoke by travels
 * where it can be read.
 *
 * The actor and the role they held at the time are not in here — they are the
 * audit row's own `actor_id` and `actor_role` columns, snapshotted from the
 * request context by `writeAuditLog`, which is what makes "who let this person
 * in, and with what authority" answerable after that actor has been promoted or
 * deactivated.
 *
 * The barangay is absent because there is not one. That is §56.1's whole point
 * rather than an omission: the invitee's scope is assigned later, and the
 * assignment is its own auditable event.
 */
function auditableValues(invitation: IssuedInvitation) {
  return {
    emailAddress: invitation.emailAddress,
    role: invitation.role,
    clerkInvitationId: invitation.id,
  };
}

/**
 * Invites one colleague, and records who did it (§56.1, §46).
 *
 * The order is Clerk first, then the audit row, and it is the only order
 * available. An invitation Clerk has accepted cannot be un-sent by rolling a
 * Postgres transaction back, so writing the audit row first would mean a
 * trail claiming an invitation that a failed Clerk call never issued — a
 * record of something that did not happen, which is worse than the reverse. It
 * also means the row can carry Clerk's own invitation id, which is what §56's
 * screen revokes by.
 *
 * The residual window is the audit row failing after Clerk accepted, and it is
 * stated rather than hidden: the administrator is told the request failed, the
 * log names the invitation that is nonetheless outstanding, and the invitation
 * is revocable in Clerk. It cannot be closed from here — the one thing that
 * would close it is a transaction Clerk could join.
 *
 * The transaction is still a transaction, for one row, deliberately
 * (CODING_STANDARDS 4.2): the moment §56's screen writes anything of its own
 * beside the invitation, the row and its audit entry are already committing
 * together rather than needing to be retrofitted into a transaction that was
 * never opened.
 */
export async function inviteUser(
  context: TenantRequestContext,
  db: SchemaDatabase,
  issue: OrganizationInvitationIssuer,
  // `InvitationRequest` itself rather than a second type of the same four
  // fields: the route composes the validated body with the organization and
  // the landing URL it derived from the *hostname*, and what this function
  // adds to that is the audit row, not another shape.
  request: InvitationRequest,
): Promise<IssuedInvitation> {
  const outcome = await issue(request);

  if (outcome.kind !== "ISSUED") {
    throw alreadyInvolvedError(outcome.kind);
  }

  const { invitation } = outcome;

  try {
    await db.transaction(async (tx) => {
      await writeAuditLog(context, tx, {
        entityType: USER_INVITATION_ENTITY_TYPE,
        // Null, and `auditableValues` says why: the column is a MICS uuid and
        // the invitation is Clerk's.
        entityId: null,
        // No barangay. The event happened to the municipality — nobody has a
        // barangay yet, which is what §56.1 is about — and naming the actor's
        // would attribute it to a unit that took no part in it.
        barangayId: null,
        action: USER_INVITED,
        // Against `null`, which `buildAuditDiff` reads as a create: the row
        // names what was chosen rather than a change from values that never
        // existed.
        diff: buildAuditDiff(null, auditableValues(invitation)),
      });
    });
  } catch (cause) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "The invitation was issued in Clerk and its audit row was not written",
      // The one fact the log has that nothing else does: which outstanding
      // invitation is unrecorded, so an operator can revoke it (§86).
      logFields: {
        clerkInvitationId: invitation.id,
        clerkOrgId: request.clerkOrgId,
      },
      cause,
    });
  }

  return invitation;
}

/**
 * The refusal for an address that is already in, or already asked in (§85).
 *
 * `VALIDATION_FAILED` with the message on `emailAddress`, which is ADR-0015's
 * reading applied to a second system rather than to a unique constraint. The
 * browser parses the same zod contract the route does, so the only refusals it
 * cannot produce for itself are the ones that took a look at Clerk to
 * discover — and both of these did. Reported as a bare `CONFLICT` the form
 * would show "that change conflicts with the current data, please reload and
 * try again", which is not true and would not help: the administrator has to
 * change the address they typed, or go and revoke the invitation they forgot
 * about.
 *
 * The two messages differ, and that is not a disclosure worth withholding: the
 * actor holds `org:user:invite` in this organization, so "already a member"
 * tells them nothing about a municipality that is not theirs
 * (CODING_STANDARDS 7.2 is about another tenant's records). Which of the two
 * it is, is the difference between an administrator who knows to look at the
 * roster and one who invites again.
 */
function alreadyInvolvedError(kind: "ALREADY_A_MEMBER" | "ALREADY_INVITED"): AppError {
  const message =
    kind === "ALREADY_A_MEMBER"
      ? "This municipality already has a member with this address."
      : "This address already has an invitation waiting. Revoke it before sending another.";

  return new AppError("VALIDATION_FAILED", {
    detail: `The invitation was refused: ${kind}`,
    logFields: { refusalReason: kind },
    fieldErrors: { emailAddress: message },
  });
}
