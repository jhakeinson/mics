import { and, eq, exists, gt, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  barangays,
  pendingInvitations,
  users,
  type PendingScopeDropReason,
} from "@/db/schema";
import { tenantOwned } from "@/db/tenant-scope";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
// The narrow file and not `@/modules/auth`, whose barrel pulls in session
// resolution and the database client: `SUPER_ADMIN_ROLE` is a constant, and
// this file is on the webhook's import path (§16.3).
import { SUPER_ADMIN_ROLE } from "@/modules/auth/super-admin";

/**
 * The storage for a scope chosen before its owner exists (PRD §56.1,
 * ADR-0017; #66).
 *
 * Two groups of function, and the split is the same one
 * `./repository.ts` makes for the mirror itself.
 *
 * The first is request-time and unexceptional: `insertPendingInvitation` and
 * `prunePendingInvitations` take a `TenantRequestContext` first and carry the
 * `municipality_id` predicate, so a call without a tenant fails to compile
 * (ADR-0002) and the row written belongs to the hostname's municipality and to
 * no other (§14, CODING_STANDARDS 1.1, 1.2).
 *
 * The second is the webhook's, which has no request context because it has no
 * request: Clerk answers without a session and there is no hostname to resolve
 * a tenant from (§16.3). What replaces it is stricter rather than looser — the
 * municipality is the one `findMunicipalityIdByClerkOrgId` produced from the
 * organization id Clerk *signed*, and every read below takes it as an argument
 * and filters by it. `discardPendingInvitation` is the one function with no
 * municipality in its predicate, and it is keyed by Clerk's own invitation id
 * from a Svix-verified payload rather than by anything a caller could name.
 *
 * There is now a third, and it takes the municipality as an argument for a
 * reason of its own: §21.4's platform-initiated invitation (#68). A platform
 * request resolves to *no* tenant (§20.2), so there is no
 * `TenantRequestContext` to pass, and assembling one from an id a caller sent
 * would be exactly the CODING_STANDARDS 1.1 breach the platform boundary exists
 * to prevent. What stands in for the context is `platformRoute`'s own check,
 * which has already refused every request carrying a tenant or an organization,
 * plus a resolution of the named id to a real, unarchived, organization-backed
 * municipality before any of these run.
 */

/**
 * Re-exported from the schema so `./invited-scope` can name the reason without
 * importing `@/db/schema` itself: that import is what
 * `tests/unit/tenant-repository-contract.test.ts` reads as "this file can build
 * a query", and a file that only decides what to *do* with a scope should not be
 * on that list.
 */
export type { PendingScopeDropReason };

/** What the invitation route records about a scope nobody can act on yet. */
export type NewPendingInvitation = {
  readonly clerkInvitationId: string;
  readonly emailAddress: string;
  readonly role: string;
  readonly barangayId: string | null;
  readonly expiresAt: Date;
};

/**
 * A pending invitation the webhook has matched to an arriving membership.
 *
 * The actor and their role travel with it because the audit row for a *dropped*
 * scope has no session behind it to take them from (§46): the event belongs to
 * the administrator who chose the barangay, not to the webhook that could not
 * apply it.
 */
export type ClaimedInvitation = {
  readonly clerkInvitationId: string;
  readonly barangayId: string | null;
  readonly invitedBy: string | null;
  readonly invitedByRole: string | null;
  /**
   * Non-null when a platform administrator chose the scope (§21.4; #68), and
   * then `invitedBy` is null — there is no mirror row for a platform actor.
   *
   * Carried for the same reason the other two are: the audit row for a dropped
   * scope has no session behind it, and "a platform administrator chose this,
   * and here is which one" is what §46 wants said on a municipality's own trail
   * rather than an event that appears to have no author.
   */
  readonly invitedByPlatformActor: string | null;
};

/**
 * Records the barangay an administrator chose for an invitee (§56.1).
 *
 * The actor and the role they held at the time come from the context rather
 * than from a parameter, for the same reason `writeAuditLog` takes them from
 * there (§46): they are a snapshot of the request, and a caller able to name
 * them could attribute an invitation to somebody who did not send it.
 *
 * **This write cannot be allowed to fail, and both statements below are about
 * that.** Clerk has already issued the invitation by the time it runs, and an
 * invitation Clerk has accepted cannot be un-sent (`inviteUser`): a constraint
 * violation here would turn a sent invitation into a 500 the administrator can
 * only read as "nothing happened".
 *
 * So a *superseded* live row for the same address is retired first. Reaching
 * this point means `hasPendingInvitation` found no pending Clerk invitation for
 * the address, so a live row here describes an invitation Clerk no longer has —
 * one revoked in the dashboard, or expired — whose
 * `organizationInvitation.revoked` never arrived or was never subscribed to. It
 * is deleted rather than resolved: there is no member it could explain anything
 * to, exactly as `discardPendingInvitation` reasons.
 *
 * And the insert itself is `onConflictDoUpdate` on Clerk's invitation id, for
 * the narrower case of the same invitation being recorded twice: an id already
 * present is this same invitation, so the newest choice wins rather than the
 * insert failing on a row that says the same thing.
 */
export async function insertPendingInvitation(
  context: TenantRequestContext,
  db: SchemaDatabase,
  invitation: NewPendingInvitation,
): Promise<void> {
  await db
    .delete(pendingInvitations)
    .where(
      tenantOwned(
        context,
        pendingInvitations,
        eq(sql`lower(${pendingInvitations.emailAddress})`, invitation.emailAddress.toLowerCase()),
        isNull(pendingInvitations.resolvedAt),
        ne(pendingInvitations.clerkInvitationId, invitation.clerkInvitationId),
      ),
    );

  await db
    .insert(pendingInvitations)
    .values({
      municipalityId: context.municipalityId,
      clerkInvitationId: invitation.clerkInvitationId,
      emailAddress: invitation.emailAddress,
      role: invitation.role,
      barangayId: invitation.barangayId,
      invitedBy: context.actorId,
      invitedByRole: context.actorRole,
      expiresAt: invitation.expiresAt,
    })
    .onConflictDoUpdate({
      target: pendingInvitations.clerkInvitationId,
      set: {
        role: sql`excluded.role`,
        barangayId: sql`excluded.barangay_id`,
        expiresAt: sql`excluded.expires_at`,
        updatedAt: sql`now()`,
      },
    });
}

/**
 * Deletes this municipality's spent and expired rows (ADR-0017's lifecycle).
 *
 * Housekeeping and never correctness: an expired invitation is already matched
 * by nothing, because `claimPendingInvitation` bounds its read by `expires_at`.
 * What this stops is a table that only ever grows, and it runs in the
 * invitation's own transaction rather than in a job — the moment an
 * administrator sends one is the moment the municipality's outstanding
 * invitations are being thought about anyway, and a cron for a handful of rows
 * per municipality would be a moving part with nothing to do.
 *
 * Three kinds of row go. An unresolved one past its expiry can no longer scope
 * anybody. A resolved one that dropped nothing has said everything it had to
 * say: the barangay is on the mirror row, which is authoritative (§22.1). And a
 * resolved one that *did* drop a scope goes once the member has been given a
 * barangay after all — the explanation is spent, because the thing it explained
 * is over.
 *
 * That last clause is what stops the warning outliving its truth. §56's screen
 * shows it only while the member is unassigned, so an assigned member's row
 * shows nothing either way; without the clause, a member assigned and later
 * unassigned again would carry an explanation naming a deactivation that is no
 * longer the reason.
 *
 * A dropped row whose member is *still* unassigned stays, because it is the
 * only record of the drop that screen can read.
 */
export async function prunePendingInvitations(
  context: TenantRequestContext,
  db: SchemaDatabase,
  now: Date,
): Promise<void> {
  await db
    .delete(pendingInvitations)
    .where(tenantOwned(context, pendingInvitations, spentOrLapsed(db, now)));
}

/**
 * The same housekeeping, for the surface that has no tenant context to take a
 * municipality from (§21.4; #68).
 *
 * The municipality is an argument rather than a context, exactly as the
 * webhook-side reads below take one — and for a stricter reason than theirs.
 * A platform request resolves to *no* tenant (§20.2), so there is no
 * `TenantRequestContext` to construct, and assembling one out of an id a caller
 * named would be the CODING_STANDARDS 1.1 breach §21.4 exists to prevent. What
 * makes the id safe here is that `platformRoute` has already refused every
 * request carrying a tenant or an organization, and the id has been resolved to
 * a real municipality before this runs.
 *
 * One predicate rather than two spellings of it: `spentOrLapsed` is shared, so
 * the two entry points cannot come to disagree about which rows are spent.
 */
export async function prunePendingInvitationsIn(
  db: SchemaDatabase,
  municipalityId: string,
  now: Date,
): Promise<void> {
  await db
    .delete(pendingInvitations)
    .where(
      and(eq(pendingInvitations.municipalityId, municipalityId), spentOrLapsed(db, now)),
    );
}

/**
 * The three kinds of row the paragraphs above describe, as one condition.
 *
 * It carries no municipality: the tenant predicate is the caller's, which is
 * what keeps `tenantOwned` on the request-time path and an explicit,
 * already-resolved id on the platform one.
 */
function spentOrLapsed(db: SchemaDatabase, now: Date): SQL {
  return or(
    and(isNull(pendingInvitations.resolvedAt), lt(pendingInvitations.expiresAt, now)),
    and(isNotNull(pendingInvitations.resolvedAt), isNull(pendingInvitations.droppedReason)),
    and(
      isNotNull(pendingInvitations.droppedReason),
      // The member has a barangay now, so the drop explains nothing. The
      // subquery carries the municipality as well as the Clerk user id: a
      // Clerk id is not tenant-unique (§20.1), and the row being deleted is
      // this municipality's.
      exists(
        db
          .select({ assigned: sql`1` })
          .from(users)
          .where(
            and(
              eq(users.municipalityId, pendingInvitations.municipalityId),
              eq(users.clerkUserId, pendingInvitations.clerkUserId),
              isNotNull(users.barangayId),
            ),
          ),
      ),
    ),
  )!;
}

/**
 * What a live row says about an invitation somebody else already sent (#68).
 *
 * Only what a refusal has to name: the address is the caller's own input and
 * the municipality is the one they named, so the fact worth reporting is
 * *when* the outstanding invitation lapses — which is the operator's next
 * question and the thing that tells them whether to wait or to go and revoke
 * it.
 */
export type LivePendingInvitation = {
  readonly clerkInvitationId: string;
  readonly expiresAt: Date;
};

/**
 * The live invitation for an address in a municipality, or `null` (#68).
 *
 * The table-side half of the refusal a platform-initiated invitation needs, and
 * it exists because the municipal route's own duplicate check is *Clerk-side*:
 * `hasPendingInvitation` reads Clerk's pending list, which says nothing about
 * the scope a municipal administrator recorded against the same address here.
 * A platform invite that only asked Clerk would pass, and
 * `insertPendingInvitation`'s delete-a-superseded-live-row step would then
 * retire that administrator's recorded scope silently.
 *
 * Bounded by `expires_at` for `claimPendingInvitation`'s reason: a lapsed row
 * scopes nobody, so it is not an invitation anybody is waiting on and not a
 * reason to refuse a fresh one.
 *
 * A read is not the guarantee. `insertPlatformPendingInvitation` leaves the
 * partial unique index to refuse the write, and this read exists to say *which*
 * invitation is outstanding — a constraint violation knows the row is there and
 * cannot name it.
 */
export async function findLivePendingInvitation(
  db: SchemaDatabase,
  municipalityId: string,
  emailAddress: string,
  now: Date,
): Promise<LivePendingInvitation | null> {
  const [row] = await db
    .select({
      clerkInvitationId: pendingInvitations.clerkInvitationId,
      expiresAt: pendingInvitations.expiresAt,
    })
    .from(pendingInvitations)
    .where(
      and(
        eq(pendingInvitations.municipalityId, municipalityId),
        eq(sql`lower(${pendingInvitations.emailAddress})`, emailAddress.toLowerCase()),
        isNull(pendingInvitations.resolvedAt),
        gt(pendingInvitations.expiresAt, now),
      ),
    )
    .limit(1);

  return row ?? null;
}

/** What a platform administrator's invitation records (§21.4, §46; #68). */
export type NewPlatformPendingInvitation = NewPendingInvitation & {
  /** The municipality they named — there is no hostname to resolve one from. */
  readonly municipalityId: string;
  /** Clerk's id for the platform actor. `invited_by` stays null (§20.2). */
  readonly platformActorClerkUserId: string;
};

/**
 * Records the scope a platform administrator chose, and refuses to displace
 * anybody else's (#68).
 *
 * `insertPendingInvitation` with its first statement deliberately removed, and
 * that removal is the whole difference. Retiring a superseded live row is a
 * leniency the *municipal* surface earns: reaching it means Clerk holds no
 * pending invitation for the address, so a live row there describes an
 * invitation Clerk no longer has — one revoked in the dashboard whose
 * `organizationInvitation.revoked` never arrived — and failing on it would turn
 * a legitimate re-invite into a 500 on an invitation that was actually sent.
 *
 * Across surfaces the same delete would retire a scope a municipal
 * administrator recorded, and their own screen would then explain an access
 * nobody there chose. Clearing an outstanding invitation stays the
 * municipality's action, or a revoke in Clerk. So the platform path leaves the
 * row alone and `pending_invitations_live_address_key` refuses the insert —
 * a guarantee against the constraint rather than the outcome of a prior read,
 * the same relationship `createBarangay` has with its own (ADR-0015).
 *
 * `onConflictDoUpdate` on Clerk's invitation id survives, because it answers a
 * different question: an id already present is *this same invitation* recorded
 * twice, and the newest choice winning is right there.
 */
export async function insertPlatformPendingInvitation(
  db: SchemaDatabase,
  invitation: NewPlatformPendingInvitation,
): Promise<void> {
  await db
    .insert(pendingInvitations)
    .values({
      municipalityId: invitation.municipalityId,
      clerkInvitationId: invitation.clerkInvitationId,
      emailAddress: invitation.emailAddress,
      role: invitation.role,
      barangayId: invitation.barangayId,
      // Null, and the check constraint keeps it so: a platform actor has no
      // mirror row to reference (§20.2), and the capacity is the role below.
      invitedBy: null,
      invitedByRole: SUPER_ADMIN_ROLE,
      invitedByPlatformActor: invitation.platformActorClerkUserId,
      expiresAt: invitation.expiresAt,
    })
    .onConflictDoUpdate({
      target: pendingInvitations.clerkInvitationId,
      set: {
        role: sql`excluded.role`,
        barangayId: sql`excluded.barangay_id`,
        expiresAt: sql`excluded.expires_at`,
        updatedAt: sql`now()`,
      },
    });
}

/**
 * The live invitation for an arriving membership, under its write lock, or
 * `null` (§56.1, ADR-0017).
 *
 * Matched by the municipality and the address, because that is all the
 * membership event carries: Clerk's `organizationMembership.created` names the
 * organization and the member, and not the invitation they accepted. The
 * partial unique index is what makes the match unambiguous — at most one
 * unresolved row per address per municipality — so this is a lookup rather than
 * a choice between candidates.
 *
 * Bounded by `expires_at`, which is the whole of the expiry lifecycle: a
 * membership that somehow arrives after the invitation lapsed is scoped by
 * nothing, and the member is unassigned exactly as §56.1 requires.
 *
 * `for update` because the caller resolves the row in the same transaction, and
 * two deliveries of two different messages about one membership would otherwise
 * both claim it — the ledger only makes a *redelivery* of the same message
 * idempotent (ADR-0005).
 */
export async function claimPendingInvitation(
  db: SchemaDatabase,
  municipalityId: string,
  emailAddress: string,
  now: Date,
): Promise<ClaimedInvitation | null> {
  const [row] = await db
    .select({
      clerkInvitationId: pendingInvitations.clerkInvitationId,
      barangayId: pendingInvitations.barangayId,
      invitedBy: pendingInvitations.invitedBy,
      invitedByRole: pendingInvitations.invitedByRole,
      invitedByPlatformActor: pendingInvitations.invitedByPlatformActor,
    })
    .from(pendingInvitations)
    .where(
      and(
        eq(pendingInvitations.municipalityId, municipalityId),
        // Lowercased on both sides rather than trusted: the column is written
        // through `inviteUserInput`, which normalizes, but Clerk's membership
        // payload carries whatever spelling the member's own identifier has,
        // and a missed match would leave somebody unscoped for a reason nobody
        // could see.
        eq(sql`lower(${pendingInvitations.emailAddress})`, emailAddress.toLowerCase()),
        isNull(pendingInvitations.resolvedAt),
        gt(pendingInvitations.expiresAt, now),
      ),
    )
    .limit(1)
    .for("update");

  return row ?? null;
}

/**
 * Whether a barangay is still one this municipality can scope somebody to
 * (§47, §55).
 *
 * The webhook's own read, and the reason it is not `findBarangay`: that function
 * takes a `TenantRequestContext` and there is no request here. The predicate is
 * the same one — the municipality resolved from the organization Clerk signed —
 * written out because the tenant is an argument rather than a context
 * (`./repository.ts`'s header makes the same distinction for the mirror).
 *
 * `null` covers both "no such barangay" and "another municipality's", which is
 * the same indistinguishability `findBarangay` gives a request: the outcome is
 * that the scope is dropped, and the member arrives unassigned.
 */
export async function findScopableBarangay(
  db: SchemaDatabase,
  municipalityId: string,
  barangayId: string,
): Promise<{ readonly name: string; readonly active: boolean } | null> {
  const [row] = await db
    .select({ name: barangays.name, status: barangays.status })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, municipalityId), eq(barangays.id, barangayId)))
    .limit(1);

  return row === undefined ? null : { name: row.name, active: row.status === "ACTIVE" };
}

/**
 * Spends the row: the invitation has been accepted, and this is what came of
 * its scope (ADR-0017).
 *
 * `resolved_at` is what stops it scoping a second membership, and the
 * `clerk_user_id` it records is what joins a dropped scope to the member §56's
 * screen is showing — the mirror is keyed by it, and this table had no user to
 * name until now.
 *
 * `dropped_reason` is null when the barangay was applied, which is the ordinary
 * case and has nothing to explain.
 *
 * The municipality is an argument rather than read off the row: this is the
 * webhook's side of the table, where the tenant is the one
 * `findMunicipalityIdByClerkOrgId` resolved from the organization Clerk signed
 * (see the header), and the delete below needs it as a predicate.
 */
export async function resolvePendingInvitation(
  db: SchemaDatabase,
  municipalityId: string,
  clerkInvitationId: string,
  outcome: {
    readonly clerkUserId: string;
    readonly droppedReason: PendingScopeDropReason | null;
  },
  now: Date,
): Promise<void> {
  if (outcome.droppedReason !== null) {
    /*
     * The member's *previous* dropped scope, if they have one, goes first.
     *
     * `pending_invitations_dropped_member_key` allows one per member, which is
     * what lets §56's list join this table plainly rather than deduplicating
     * rows — and a member can genuinely be dropped twice: deactivated,
     * re-invited into another barangay, and that barangay deactivated too. The
     * newest explanation is the true one, and the older row explains a scope
     * nobody is waiting on any more.
     *
     * Deleted rather than left for the constraint to reject, because the
     * rejection would happen *inside the webhook's transaction*: the delivery
     * would fail, Svix would retry it forever, and the member would never be
     * mirrored at all — the silent drift the whole ledger exists to prevent
     * (ADR-0005).
     */
    await db
      .delete(pendingInvitations)
      .where(
        and(
          eq(pendingInvitations.municipalityId, municipalityId),
          eq(pendingInvitations.clerkUserId, outcome.clerkUserId),
          isNotNull(pendingInvitations.droppedReason),
          ne(pendingInvitations.clerkInvitationId, clerkInvitationId),
        ),
      );
  }

  await db
    .update(pendingInvitations)
    .set({
      resolvedAt: now,
      clerkUserId: outcome.clerkUserId,
      droppedReason: outcome.droppedReason,
    })
    .where(eq(pendingInvitations.clerkInvitationId, clerkInvitationId));
}

/**
 * Drops the row for an invitation Clerk says was revoked (ADR-0017).
 *
 * Deleted rather than resolved, because there is nobody to explain anything to:
 * a revoked invitation produces no member, so there is no row on §56's screen
 * for a warning to hang off and nothing the scope could later be applied to.
 *
 * Keyed by the invitation id alone, and that is not the missing tenant
 * predicate CODING_STANDARDS 1.2 warns about. The id is Clerk's, minted by
 * Clerk, and arrives inside a Svix-verified payload — it is not a caller's
 * input, and it is this table's primary key, so it names one row or none. There
 * is also no municipality to filter by: the revocation event names the
 * invitation and nothing this build resolves a tenant from.
 */
export async function discardPendingInvitation(
  db: SchemaDatabase,
  clerkInvitationId: string,
): Promise<void> {
  await db
    .delete(pendingInvitations)
    .where(eq(pendingInvitations.clerkInvitationId, clerkInvitationId));
}
