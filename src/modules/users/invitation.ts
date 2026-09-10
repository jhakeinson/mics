import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { requireScopableBarangay } from "./barangay-scope";
import type {
  InvitationRequest,
  IssuedInvitation,
  OrganizationInvitationIssuer,
} from "./clerk-invitations";
import { USER_INVITATION_ENTITY_TYPE } from "./invited-scope";
import { insertPendingInvitation, prunePendingInvitations } from "./pending-invitations";

/**
 * §56.1, in one function: MICS never creates a user, so a colleague arrives by
 * being invited to the municipality's Clerk organization and setting their own
 * credentials. No password travels between two people, and no route brings a
 * user into existence — §21.3 declares `org:user:invite` and deliberately no
 * create permission.
 *
 * The administrator may choose the invitee's barangay in the same action, for a
 * barangay-level role (#66, ADR-0017). What that adds is a *record of their
 * choice* and nothing else: this operation still writes no mirror row and
 * assigns no scope, because there is nobody to assign one to. The barangay goes
 * into `pending_invitations`, and the membership webhook — still the mirror's
 * only writer (§16.3, ADR-0005) — applies it when the member actually arrives.
 *
 * So what the invitee can do between accepting and having a scope is unchanged,
 * and it is *nothing*. A member who arrives with no barangay — because none was
 * chosen, or because the one that was is no longer assignable — has a mirror row
 * with `barangay_id` null; `resolveScope` reads a barangay-scoped role with no
 * barangay as `null`, and `requireScope` refuses on that (§22.1,
 * CODING_STANDARDS 1.4). The absent scope denies rather than widens, which is
 * what makes an unfinished setup not a privilege escalation.
 *
 * Two systems, and no pretence that they are one. The invitation is Clerk's
 * and cannot be rolled back; the pending row and the audit row are ours. See
 * `inviteUser` for the ordering that follows from it.
 */

/**
 * §37's event name for this write, in §56's own vocabulary ("Invite"), so "who
 * let this person in" is one grep.
 *
 * The entity type it is written against is `USER_INVITATION_ENTITY_TYPE` and
 * not `user`: there is no user yet, which is §56.1's whole premise, and a trail
 * saying otherwise would claim a row that appears only when the invitee
 * accepts. It lives in `./invited-scope` because the webhook writes a second
 * event against the same entity and must not import this file (#66).
 */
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
 * The barangay is here, and it used to be absent on the grounds that there was
 * not one (#66). It is the third thing the actor chose, so §46's "who let this
 * person in, and with what" is incomplete without it — and a scope the webhook
 * later drops is a *second* event against the same invitation
 * (`USER_INVITATION_SCOPE_DROPPED`), which only reads as a change because this
 * row said what was chosen.
 *
 * Null when none was chosen, which is a real value rather than an omission: it
 * is what the trail says about a member who was deliberately left for a later
 * assignment (§56.1).
 */
function auditableValues(invitation: IssuedInvitation, barangayId: string | null) {
  return {
    emailAddress: invitation.emailAddress,
    role: invitation.role,
    barangayId,
    clerkInvitationId: invitation.id,
  };
}

/**
 * The barangay the invitee will arrive in, and who chose it (#66).
 *
 * Separate from `InvitationRequest`, which is Clerk's four fields, because the
 * barangay is not Clerk's and never travels there: §22.1 is that Clerk carries
 * the role and MICS carries the scope, and a field on the Clerk request would
 * be the first place that stopped being true.
 */
export type InvitedScope = {
  /** Null when none was chosen, which stays legal and means no access (§56.1). */
  readonly barangayId: string | null;
};

/**
 * Invites one colleague, records the scope chosen for them, and records who did
 * it (§56.1, §46, ADR-0017).
 *
 * The barangay is checked *before* Clerk is asked for anything, and that order
 * is the point: a barangay this municipality cannot scope somebody to — another
 * tenant's, a deactivated one, one beside a municipality-wide role — is refused
 * with nothing sent and nobody invited (`requireScopableBarangay`). The
 * alternative is an invitation an administrator has to revoke because the form
 * told them about their mistake afterwards.
 *
 * Then Clerk, then the two MICS rows, and that order is the only one available.
 * An invitation Clerk has accepted cannot be un-sent by rolling a Postgres
 * transaction back, so writing our rows first would mean a pending scope and a
 * trail claiming an invitation that a failed Clerk call never issued — a record
 * of something that did not happen, which is worse than the reverse. It also
 * means both rows can carry Clerk's own invitation id, which is what §56's
 * screen revokes by and what the pending row is keyed by.
 *
 * The pending row and the audit row commit together (§84,
 * CODING_STANDARDS 4.2), which is what the transaction was opened for before
 * there was a second row in it: a scope recorded with nothing in the trail
 * saying who chose it would be an assignment with no author.
 *
 * The residual window is the same one as before and is stated rather than
 * hidden: our rows failing after Clerk accepted. The administrator is told the
 * request failed, the log names the invitation that is nonetheless outstanding,
 * and it is revocable in Clerk — where revoking it also removes the pending
 * row, if there is one, through `organizationInvitation.revoked`. What cannot
 * happen is a scope surviving without its trail, or either surviving a refused
 * invitation.
 */
export async function inviteUser(
  context: TenantRequestContext,
  db: SchemaDatabase,
  issue: OrganizationInvitationIssuer,
  // `InvitationRequest` itself rather than a second type of the same four
  // fields: the route composes the validated body with the organization and
  // the landing URL it derived from the *hostname*, and what this function
  // adds to that is the two MICS rows, not another shape.
  request: InvitationRequest,
  scope: InvitedScope,
): Promise<IssuedInvitation> {
  // Against the rows, and against the *hostname's* tenant: the id is a caller's
  // input and an id is not an authorization (§14, §63,
  // CODING_STANDARDS 1.1, 1.6). The contract has already refused a barangay
  // beside a municipality-wide role at the boundary; this refuses it again,
  // here, where the rows are.
  await requireScopableBarangay(context, db, { role: request.role, ...scope });

  const outcome = await issue(request);

  if (outcome.kind !== "ISSUED") {
    throw alreadyInvolvedError(outcome.kind);
  }

  const { invitation } = outcome;

  try {
    await db.transaction(async (tx) => {
      await insertPendingInvitation(context, tx, {
        clerkInvitationId: invitation.id,
        emailAddress: invitation.emailAddress,
        role: invitation.role,
        barangayId: scope.barangayId,
        expiresAt: invitation.expiresAt,
      });

      await writeAuditLog(context, tx, {
        entityType: USER_INVITATION_ENTITY_TYPE,
        // Null, and `auditableValues` says why: the column is a MICS uuid and
        // the invitation is Clerk's.
        entityId: null,
        // No barangay, even when one was chosen. `audit_logs.barangay_id` is
        // the scope the event *happened in* (§46), and this one happened to the
        // municipality: there is no member in that barangay yet, and there may
        // never be. The chosen barangay is a value in the diff, where it reads
        // as the decision it is.
        barangayId: null,
        action: USER_INVITED,
        // Against `null`, which `buildAuditDiff` reads as a create: the row
        // names what was chosen rather than a change from values that never
        // existed.
        diff: buildAuditDiff(null, auditableValues(invitation, scope.barangayId)),
      });

      // Last, and in the same transaction, because it is housekeeping rather
      // than part of the invitation: this municipality's expired and spent rows
      // (ADR-0017). A failure here would roll the invitation's own rows back,
      // which is why it is a `delete` over one municipality's handful of rows
      // and not a scan.
      await prunePendingInvitations(context, tx, new Date());
    });
  } catch (cause) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "The invitation was issued in Clerk and its MICS rows were not written",
      // The one fact the log has that nothing else does: which outstanding
      // invitation is unrecorded, so an operator can revoke it (§86).
      logFields: {
        clerkInvitationId: invitation.id,
        clerkOrgId: request.clerkOrgId,
        barangayId: scope.barangayId,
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
