import type { SchemaDatabase } from "@/db/client";
import { MUNICIPAL_ADMIN_ROLE } from "@/lib/auth/scope";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { requestLogger } from "@/lib/logging/server";
import { buildAuditDiff, writeAuditLog, type AuditRecord } from "@/modules/audit";
import { findBarangay } from "@/modules/barangays";

import { revokeMembership, restoreMembership, setMembershipRole } from "./clerk-memberships-write";
import type { UserAssignmentInput } from "./contract";
import { barangayApplies } from "./contract";
import {
  applyUserAssignment,
  findMunicipalityUser,
  lockActiveMunicipalAdmins,
  lockMirroredUser,
  markMirroredUserStatus,
  type MirroredUser,
  type MunicipalityUser,
  type UserStatus,
} from "./repository";

/**
 * The three things a municipal administrator does to their municipality's staff
 * (PRD §56, §21.3): set someone's role and barangay, close their account, and
 * open it again.
 *
 * Each spans two systems, which is what makes this file more than the barangay
 * administration it otherwise resembles. §56.1 is explicit that role assignment
 * happens in Clerk and barangay assignment happens in MICS, and that the
 * administrator is to be shown one operation rather than two — so the
 * interesting decision here is what "one operation" means when one of the two
 * writes cannot be rolled back.
 *
 * ## The order, and why it is not the same in both directions
 *
 * MICS first and Clerk last, always: the MICS half is inside a transaction and
 * can be rolled back, the Clerk half cannot. A Clerk failure therefore takes
 * the whole change down with it, and the state that holds afterwards is the
 * state that held before — no half-applied change (§84,
 * CODING_STANDARDS 4.2, 5.3).
 *
 * That is right for an *opening* change: an assignment and a reactivation both
 * grant access, and a failure has to leave the account no wider open than it
 * was.
 *
 * It is wrong for a deactivation, and `setUserActivation` deliberately does
 * something else. `users.status` is the immediate authority on access
 * (§16.5, CODING_STANDARDS 1.8) — it is the half that actually closes the
 * account, checked server-side on every request — so it is committed whether or
 * not Clerk can be reached, and the revoke is attempted afterwards. Rolling a
 * deactivation back because Clerk had a bad minute would leave a compromised
 * account open, which is the one outcome §56.2 exists to prevent. The outcome
 * says whether the membership was revoked, so an administrator is told plainly
 * that the MICS half held and the Clerk half has still to be repaired
 * (`pnpm db:mirror:reconcile`, #62) rather than being shown a success that
 * overstates itself.
 *
 * So both directions fail safe: an opening change fails closed, and a closing
 * change stays closed.
 *
 * ## The locks, and their order
 *
 * Both mutations take §56.2's administrator seats under lock *before* the row
 * they are about, and unconditionally. The seats are what the last-seat guard
 * counts, and a consistent lock order is what keeps two administrators acting
 * at the same moment from deadlocking on each other's target row.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const USER_ENTITY_TYPE = "user";

/**
 * §37's event names for the writes this file makes.
 *
 * One event for the assignment and not two, because §56.1 makes it one
 * operation: `changed_fields` names whichever of the role and the barangay
 * actually moved, which is what the trail is asked afterwards. Deactivation and
 * reactivation are named events of their own rather than a status diff, for
 * §55's reason — "when did this account stop working" is a question the trail
 * is asked directly, and greppability is why §37 names events at all.
 */
export const USER_ASSIGNED = "user.assigned";
export const USER_DEACTIVATED = "user.deactivated";
export const USER_REACTIVATED = "user.reactivated";

/** Which event a move to each state is (§37). Total, so a third state is a compile error. */
const STATUS_EVENTS: Readonly<Record<UserStatus, string>> = {
  ACTIVE: USER_REACTIVATED,
  INACTIVE: USER_DEACTIVATED,
};

/**
 * The columns §46 records a user's history over: what an administrator can
 * change, and nothing else.
 *
 * The Clerk identifiers, the tenant and the timestamps are absent deliberately.
 * None of them is an edit, and a diff naming them would bury the one field that
 * moved.
 */
function auditableValues(user: Pick<MirroredUser, "role" | "barangayId" | "status">): AuditRecord {
  return { role: user.role, barangayId: user.barangayId, status: user.status };
}

/**
 * The outcome of a change to whether an account may act (§56.2).
 *
 * `membershipApplied` is the honest half of the asymmetry described above: on a
 * reactivation it is always true, because a failure to restore the membership
 * rolls the whole thing back and there is no outcome to report; on a
 * deactivation it may be false, and then the account is closed in MICS —
 * effective immediately, on every request — while Clerk still lists the
 * membership. Required rather than optional so a caller cannot render the
 * result without having decided what to say about it.
 */
export type ActivationOutcome = {
  readonly user: MunicipalityUser;
  readonly membershipApplied: boolean;
};

/**
 * §56.1's one operation: the role in Clerk and the barangay in MICS.
 *
 * Assigning a barangay is what turns an unscoped member into a working one — it
 * is the step that makes `resolveScope` return a `BARANGAY` scope for that user
 * (§22.1, §56.1) — and clearing it is what returns them to no access, which is
 * why `null` is a value the contract accepts rather than an omission.
 *
 * The whole of the change and its audit row are one transaction, and the Clerk
 * write is the last statement in it (§84). A caller sending the state the row
 * is already in is refused rather than answered with an unchanged row: it would
 * append an audit row naming no field, which is a mutation that did not happen
 * (§46).
 */
export async function assignUserScope(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  input: UserAssignmentInput,
): Promise<MunicipalityUser> {
  /**
   * Whether Clerk took the role before something after it failed. Only a commit
   * failure can reach that state — the Clerk write is the last statement — and
   * it is the one case where the barangay half rolls back with the role already
   * changed, so the refusal has to be able to say so.
   */
  let roleReachedClerk = false;

  try {
    return await db.transaction(async (tx) => {
      const seats = await lockActiveMunicipalAdmins(context, tx);
      const previous = await requireMirroredUser(context, tx, id);

      await requireAssignableBarangay(context, tx, input);
      requireRemainingSeat(context, seats, previous, {
        keepsSeat: input.role === MUNICIPAL_ADMIN_ROLE,
      });

      const patch = { role: input.role, barangayId: input.barangayId };
      const diff = buildAuditDiff(auditableValues(previous), patch);

      if (diff === null) {
        throw new AppError("CONFLICT", {
          detail: "The user already holds the requested role and barangay",
          logFields: { userId: id, role: input.role, barangayId: input.barangayId },
        });
      }

      const applied = await applyUserAssignment(context, tx, id, input, new Date());

      if (applied === null) {
        // The lock is held, so this cannot happen; reporting it as anything
        // but "not there" would be a claim about a row we no longer have.
        throw missingUser(id);
      }

      await writeAuditLog(context, tx, {
        entityType: USER_ENTITY_TYPE,
        entityId: applied.id,
        // The barangay the *user* now belongs to, which is §46's barangay for
        // an event about them. The one they left is in `previous_values`.
        barangayId: applied.barangayId,
        action: USER_ASSIGNED,
        diff,
      });

      // Last, and outside nothing: Clerk cannot be rolled back, so it goes
      // after every statement that can be (§56.1).
      if (previous.role !== input.role) {
        await setRoleInClerk(previous, input.role);
        roleReachedClerk = true;
      }

      const updated = await findMunicipalityUser(context, tx, id);

      if (updated === null) {
        throw missingUser(id);
      }

      return updated;
    });
  } catch (thrown) {
    if (!roleReachedClerk) {
      throw thrown;
    }

    /*
     * The commit failed after Clerk had taken the role. MICS rolled back, so
     * the barangay is unchanged *and the mirror still holds the old role* —
     * this screen reads the mirror (§16.2), so reloading it shows the old role
     * until the role-change webhook lands and converges it from the other
     * direction (#58, ADR-0005).
     *
     * Both facts are reported, because either alone misleads. Saying only that
     * the role stands would have an administrator wonder why the list
     * contradicts it; saying only that the change failed would have them set it
     * again in a system that already has it. What is described is the state
     * that actually holds, which is the two systems disagreeing for as long as
     * the webhook takes (§85, ADR-0015).
     */
    throw new AppError("CONFLICT", {
      detail: "The role reached Clerk but the MICS half of the assignment rolled back",
      logFields: { userId: id, roleHeld: true, barangayHeld: false },
      fieldErrors: {
        role: "The role was changed in the sign-in system, but this list has not caught up yet and still shows the old one.",
        barangayId:
          "The barangay assignment did not save and is unchanged. Reload before setting it again.",
      },
      cause: thrown,
    });
  }
}

/**
 * Closes an account, or opens it again (§56.2).
 *
 * Deactivation writes `users.status` and revokes the Clerk organization
 * membership. The MICS half is what makes it immediate — status is checked
 * server-side on every request, so a compromised or departing account is closed
 * now rather than when a token happens to refresh (§16.5,
 * CODING_STANDARDS 1.8) — and it is committed whether or not the revoke
 * succeeds. See the file header for why that asymmetry is deliberate.
 *
 * Reactivation restores access without a new invitation (§56.1's invitation is
 * for somebody who has never been a member) and without touching
 * `users.barangay_id`, so somebody back from leave returns to the scope they
 * left rather than to none.
 */
export async function setUserActivation(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  status: UserStatus,
): Promise<ActivationOutcome> {
  const closing = status === "INACTIVE";

  const { user, membership } = await db.transaction(async (tx) => {
    const seats = await lockActiveMunicipalAdmins(context, tx);
    const previous = await requireMirroredUser(context, tx, id);

    if (previous.status === status) {
      throw new AppError("CONFLICT", {
        detail: "The account is already in the requested state",
        logFields: { userId: id, status },
      });
    }

    if (closing) {
      requireRemainingSeat(context, seats, previous, { keepsSeat: false });
    }

    const moved = await markMirroredUserStatus(context, tx, id, status, new Date());

    if (moved === null) {
      throw missingUser(id);
    }

    await writeAuditLog(context, tx, {
      entityType: USER_ENTITY_TYPE,
      entityId: moved.id,
      // Untouched by either direction, so it is the same barangay before and
      // after: the scope the account belongs to while it is closed, and the one
      // it comes back to.
      barangayId: moved.barangayId,
      action: STATUS_EVENTS[status],
      diff: buildAuditDiff({ status: previous.status }, { status: moved.status }),
    });

    if (!closing) {
      // An opening change, so Clerk is the last statement inside the
      // transaction and its failure rolls the reactivation back: an account
      // must not read as active in MICS while Clerk holds no membership for it.
      await restoreInClerk(previous);
    }

    const updated = await findMunicipalityUser(context, tx, id);

    if (updated === null) {
      throw missingUser(id);
    }

    return { user: updated, membership: previous };
  });

  if (!closing) {
    return { user, membershipApplied: true };
  }

  // After the commit, deliberately. The account is already closed to every
  // request; this is the convergence, and it is reported rather than allowed to
  // undo the closure (see the file header).
  try {
    await revokeMembership(membership.clerkOrgId, membership.clerkUserId);

    return { user, membershipApplied: true };
  } catch (thrown) {
    const logger = await requestLogger();

    logger.error("Clerk did not revoke a deactivated membership", {
      userId: id,
      clerkOrgId: membership.clerkOrgId,
      errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
    });

    return { user, membershipApplied: false };
  }
}

/**
 * The Clerk membership restore, with its failure named in the log.
 *
 * Reported as `INTERNAL_ERROR` and not as the `CONFLICT` the assignment's
 * failure becomes, and the difference is which message is true. `CONFLICT`
 * tells the caller to reload and try again, which is the right advice when the
 * two systems disagree about a role; an unreachable Clerk is a fault on our
 * side of the request and `INTERNAL_ERROR`'s message — try again, and contact
 * an administrator if it continues — is what an administrator can act on
 * (§85). Nothing was applied either way: this is the last statement in the
 * transaction, so the reactivation rolls back with it.
 *
 * An `AppError` rather than the raw Clerk error, so the log line says which
 * half failed instead of naming an unhandled throw (CODING_STANDARDS 7.1).
 */
async function restoreInClerk(user: MirroredUser): Promise<void> {
  try {
    await restoreMembership(user.clerkOrgId, user.clerkUserId, user.role);
  } catch (cause) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "Clerk did not restore the membership, so the reactivation was rolled back",
      logFields: {
        userId: user.id,
        clerkOrgId: user.clerkOrgId,
        statusHeld: false,
        membershipApplied: false,
      },
      cause,
    });
  }
}

/**
 * The Clerk role write, with its failure turned into an answer rather than a
 * 500.
 *
 * Clerk being unreachable is an expected condition for a call over the network,
 * not a bug in this process (CODING_STANDARDS 2.1, 7.1). The transaction is
 * still open, so throwing rolls the MICS half back — and the refusal says that
 * neither half held, which is the state that actually obtains.
 */
async function setRoleInClerk(user: MirroredUser, role: string): Promise<void> {
  try {
    await setMembershipRole(user.clerkOrgId, user.clerkUserId, role);
  } catch (cause) {
    throw new AppError("CONFLICT", {
      detail: "Clerk refused the role change, so the whole assignment was rolled back",
      logFields: {
        userId: user.id,
        clerkOrgId: user.clerkOrgId,
        role,
        roleHeld: false,
        barangayHeld: false,
      },
      fieldErrors: {
        role: "The role could not be changed in the sign-in system, so nothing was saved.",
        barangayId: "The barangay was rolled back with the role and is unchanged. Try again.",
      },
      cause,
    });
  }
}

/**
 * §56.1's two rules about a barangay assignment, checked against rows rather
 * than against the request.
 *
 * A barangay on a municipality-wide role is meaningless and is refused rather
 * than stored — the role already reaches every barangay's rows, so the column
 * would narrow nothing and a later reader would have to decide how to ignore
 * it.
 *
 * And the id must name one of *this* municipality's barangays, and an active
 * one. The lookup goes through the barangays repository, so the tenant
 * predicate is the same one that screen is built on: an id belonging to another
 * municipality simply matches no row (§14, CODING_STANDARDS 1.1, 1.2) and is
 * refused identically to an id naming nothing at all, which is what §15 and
 * CODING_STANDARDS 7.2 require — the refusal must not confirm that the barangay
 * exists somewhere else.
 *
 * Both refusals are field-level (§85, ADR-0015): the correction is to the
 * barangay the administrator picked, and a bare 409 would leave the form with a
 * message it cannot attach to anything.
 */
async function requireAssignableBarangay(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  input: UserAssignmentInput,
): Promise<void> {
  if (input.barangayId === null) {
    return;
  }

  if (!barangayApplies(input.role)) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "A barangay was supplied for a municipality-wide role",
      logFields: { role: input.role, barangayId: input.barangayId },
      fieldErrors: {
        barangayId:
          "A municipality-wide role already covers every barangay, so it cannot be assigned one.",
      },
    });
  }

  const barangay = await findBarangay(context, tx, input.barangayId);

  if (barangay === null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment is not this municipality's",
      logFields: { barangayId: input.barangayId },
      fieldErrors: { barangayId: "Choose one of this municipality's barangays." },
    });
  }

  if (barangay.status !== "ACTIVE") {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The barangay named by an assignment no longer accepts records",
      logFields: { barangayId: input.barangayId, barangayStatus: barangay.status },
      fieldErrors: {
        barangayId:
          "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.",
      },
    });
  }
}

/**
 * The guard on §21.2's last `municipal_admin` seat.
 *
 * A municipality with no active administrator has nobody who can invite one:
 * `org:user:invite` belongs to that role alone (§21.3), and the platform's
 * super administrator is deliberately not a member of any tenant (§21.4,
 * §20.2). So the seat being emptied is not a recoverable mistake — it needs an
 * operator with database credentials — and it is refused.
 *
 * Deliberately a rule about the seat rather than about the actor. It refuses an
 * administrator deactivating themselves, which is what the acceptance criteria
 * name, and equally an administrator deactivating the last of their colleagues
 * or demoting them, which empties the same seat by a route a self-check would
 * miss.
 *
 * `seats` are the ids `lockActiveMunicipalAdmins` holds a write lock on, so two
 * administrators acting at the same moment cannot both read two seats: the
 * second waits and then sees one.
 */
function requireRemainingSeat(
  context: TenantRequestContext,
  seats: readonly string[],
  target: MirroredUser,
  { keepsSeat }: { readonly keepsSeat: boolean },
): void {
  const vacating =
    target.role === MUNICIPAL_ADMIN_ROLE && target.status === "ACTIVE" && !keepsSeat;

  if (!vacating || seats.length > 1) {
    return;
  }

  throw new AppError("CONFLICT", {
    detail: "The change would leave the municipality with no active administrator",
    logFields: {
      userId: target.id,
      municipalityId: context.municipalityId,
      activeAdministrators: seats.length,
    },
    fieldErrors: {
      role: "This is the municipality's only active administrator. Give somebody else the role first.",
    },
  });
}

/**
 * The row under its write lock, or the refusal both mutations share.
 *
 * The lock is what makes the before value the audit row claims the one the
 * mutation was applied to. The predicate is the tenant's, so an id naming
 * another municipality's user is refused here — identically to an id naming
 * nothing at all (§15, CODING_STANDARDS 7.2).
 */
async function requireMirroredUser(
  context: TenantRequestContext,
  tx: SchemaDatabase,
  id: string,
): Promise<MirroredUser> {
  const user = await lockMirroredUser(context, tx, id);

  if (user === null) {
    throw missingUser(id);
  }

  return user;
}

function missingUser(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "This municipality has no user with that id",
    logFields: { userId: id },
  });
}
