import type { SchemaDatabase } from "@/db/client";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import type { MembershipEvent } from "./membership-event";
import {
  claimPendingInvitation,
  findScopableBarangay,
  resolvePendingInvitation,
  type PendingScopeDropReason,
} from "./pending-invitations";

/**
 * What becomes of a barangay chosen at invite time, when the member finally
 * arrives (PRD §56.1, §47; #66, ADR-0017).
 *
 * The webhook's half of #66, and deliberately not a second writer of the
 * mirror: this file reads the pending invitation and decides *what barangay the
 * mirror row should be inserted with*, and `applyMembershipEvent` — still the
 * mirror's only writer, still under ADR-0005's ordering rule — writes it in the
 * same statement it writes the role. A follow-up job that assigned the barangay
 * afterwards would be exactly the second writer §16.3 does not have.
 *
 * Two functions rather than one, because the mirror's write sits between them.
 * `claimInvitedScope` runs before it, so the barangay is known in time to be
 * part of the insert; `settleInvitedScope` runs after, so a *stale* event —
 * one the ordering guard suppressed — spends nobody's invitation. Both are in
 * the caller's transaction.
 */

/**
 * §46's entity type for an invitation, shared by the two events written about
 * one.
 *
 * Declared here rather than beside `inviteUser`, where it reads more naturally,
 * for a reason worth stating: this file is on the webhook's import path, and
 * `./invitation.ts` reaches the barangays module and Clerk's invitation seam.
 * A constant is not worth dragging either into a request that has no session
 * (§16.3).
 */
export const USER_INVITATION_ENTITY_TYPE = "user_invitation";

/**
 * §37's event name for a scope that could not be applied.
 *
 * A named event rather than a diff on the invitation, for §55's reason: "why
 * did this person arrive with no access" is a question the trail is asked
 * directly, and greppability is why §37 names events at all.
 */
export const USER_INVITATION_SCOPE_DROPPED = "user_invitation.scope_dropped";

/**
 * A pending invitation, and what its barangay came to.
 *
 * `barangayId` is what the mirror row is to be written with — null when none
 * was chosen *and* null when the chosen one was dropped, because those two
 * arrive at the same correct state (§56.1). `droppedReason` is what tells them
 * apart afterwards, for the administrator who is owed an explanation.
 */
export type InvitedScopeClaim = {
  readonly clerkInvitationId: string;
  readonly barangayId: string | null;
  readonly droppedBarangayId: string | null;
  readonly droppedReason: PendingScopeDropReason | null;
  readonly invitedBy: string | null;
  readonly invitedByRole: string | null;
  /** Clerk's id for the platform actor, when one issued it (§21.4; #68). */
  readonly invitedByPlatformActor: string | null;
};

/**
 * The invitation this membership is accepting, and the barangay it may be
 * scoped to.
 *
 * `null` for the ordinary case of a membership with no invitation behind it —
 * a member Clerk added directly, a reactivation, an invitation issued before
 * #66 existed — which is not an error and scopes nobody.
 *
 * A `deleted` membership claims nothing, and that is not an omission: a
 * departure is not an arrival, and consuming an outstanding invitation on one
 * would spend a scope the invitee has still to accept.
 *
 * An `updated` one *does*, and that is deliberate rather than sloppy. Delivery
 * is unordered (ADR-0005), so an arrival can legitimately be observed first as
 * an `organizationMembership.updated` — its `created` overtaken and, once the
 * newer event has landed, ignored as stale. Claiming only on `created` would
 * leave exactly that member unscoped forever. There is no member for whom this
 * is a mistake: an address cannot hold an outstanding invitation and a
 * membership at once, because Clerk refuses the invitation as
 * `ALREADY_A_MEMBER` and so does the route.
 *
 * **An inactive barangay is not applied.** `PATCH /api/users/[id]` refuses one
 * (§47, `requireScopableBarangay`), so a webhook that wrote it anyway would
 * make an invitation a back door around that rule. The member arrives with no
 * barangay and is refused everywhere, which is correct — and the reason is
 * recorded, because from the administrator's side this otherwise looks like
 * "I gave her a barangay and she still cannot see anything".
 *
 * A barangay that no longer exists at all is indistinguishable from one that
 * was never chosen: `pending_invitations.barangay_id` is `set null` on delete,
 * so there is nothing left to name. Barangays are deactivated rather than
 * deleted (§55), so this is a corner rather than the case.
 */
export async function claimInvitedScope(
  db: SchemaDatabase,
  municipalityId: string,
  event: MembershipEvent,
  now: Date,
): Promise<InvitedScopeClaim | null> {
  if (event.type === "organizationMembership.deleted" || event.emailAddress === null) {
    return null;
  }

  const pending = await claimPendingInvitation(db, municipalityId, event.emailAddress, now);

  if (pending === null) {
    return null;
  }

  const claimed = {
    clerkInvitationId: pending.clerkInvitationId,
    invitedBy: pending.invitedBy,
    invitedByRole: pending.invitedByRole,
    invitedByPlatformActor: pending.invitedByPlatformActor,
  };

  if (pending.barangayId === null) {
    return { ...claimed, barangayId: null, droppedBarangayId: null, droppedReason: null };
  }

  const barangay = await findScopableBarangay(db, municipalityId, pending.barangayId);

  return barangay?.active === true
    ? {
        ...claimed,
        barangayId: pending.barangayId,
        droppedBarangayId: null,
        droppedReason: null,
      }
    : {
        ...claimed,
        barangayId: null,
        droppedBarangayId: pending.barangayId,
        // Null when the barangay is gone rather than merely inactive: there is
        // no row to name in a sentence, and `barangay_id` on the pending row is
        // already null, so §56's screen has nothing to show and shows nothing.
        droppedReason: barangay === null ? null : "BARANGAY_INACTIVE",
      };
}

/**
 * Spends the invitation, and audits a scope that was dropped (§46, ADR-0017).
 *
 * Called only after the mirror write was actually applied, so a stale delivery
 * leaves the invitation outstanding for the event that is genuinely about this
 * arrival.
 *
 * The audit row's actor is the *administrator who chose the barangay*, not the
 * webhook: they are the person whose decision did not take effect, and §46's
 * "the role held at the time" is the role the pending row snapshotted when they
 * chose it. That is the whole reason those two columns are on the table.
 */
export async function settleInvitedScope(
  db: SchemaDatabase,
  claim: InvitedScopeClaim,
  applied: {
    readonly municipalityId: string;
    readonly clerkUserId: string;
    readonly correlationId: string;
  },
  now: Date,
): Promise<void> {
  await resolvePendingInvitation(
    db,
    applied.municipalityId,
    claim.clerkInvitationId,
    { clerkUserId: applied.clerkUserId, droppedReason: claim.droppedReason },
    now,
  );

  if (claim.droppedReason === null) {
    return;
  }

  await writeAuditLog(
    {
      municipalityId: applied.municipalityId,
      // Null for a platform-initiated invitation, and correctly so: a platform
      // actor has no mirror row for `actor_id` to reference (§20.2). The
      // capacity is on `actor_role`, which the pending row snapshotted as
      // `super_admin`, and the actor themselves travels in the values below —
      // so the municipality's own trail says a platform administrator chose
      // this and names which one, rather than showing an event with no author
      // (#68).
      actorId: claim.invitedBy,
      actorRole: claim.invitedByRole,
      correlationId: applied.correlationId,
    },
    db,
    {
      entityType: USER_INVITATION_ENTITY_TYPE,
      // Null, as the invitation's own row is: `audit_logs.entity_id` is a MICS
      // uuid (ADR-0003) and an organization invitation has no MICS row. Clerk's
      // id travels in the values.
      entityId: null,
      // Null, and not the barangay that was dropped: §46's column is the scope
      // the event happened *in*, and nobody is in that barangay — the drop is
      // precisely that nobody was put there.
      barangayId: null,
      action: USER_INVITATION_SCOPE_DROPPED,
      diff: buildAuditDiff(
        { barangayId: claim.droppedBarangayId },
        {
          barangayId: null,
          droppedReason: claim.droppedReason,
          clerkInvitationId: claim.clerkInvitationId,
          // Absent from the diff for a municipal invitation, because
          // `buildAuditDiff` omits a key whose value did not move and both
          // sides are null there. Present, and non-null, exactly when the
          // scope was a platform administrator's choice (§46, §21.4).
          invitedByPlatformActor: claim.invitedByPlatformActor,
        },
      ),
    },
  );
}
