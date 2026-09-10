import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import { isUniqueViolation } from "@/db/unique-violation";
import { buildAuditDiff, platformAuditContext, writeAuditLog } from "@/modules/audit";
import {
  findInvitableMunicipality,
  type InvitableMunicipality,
} from "@/modules/municipalities";

import { requirePlatformScopableBarangay } from "./barangay-scope";
import type {
  InvitationRequest,
  IssuedInvitation,
  OrganizationInvitationIssuer,
} from "./clerk-invitations";
import { USER_INVITED, type InvitedScope } from "./invitation";
import { USER_INVITATION_ENTITY_TYPE } from "./invited-scope";
import {
  findLivePendingInvitation,
  insertPlatformPendingInvitation,
  prunePendingInvitationsIn,
} from "./pending-invitations";

/**
 * §21.4's half of §56.1: a platform administrator invites somebody into a
 * municipality they name, with the scope chosen in the same action (#68).
 *
 * The one difference from `./invitation.ts` is where the municipality comes
 * from, and it is why this is a different operation rather than a branch in
 * that one. A municipal administrator's invitation takes its municipality from
 * the hostname and can take it from nowhere else (§14, §20.1,
 * CODING_STANDARDS 1.1). A platform actor resolves to no tenant at all (§20.2),
 * so the municipality is an input — and an input is not an authorization
 * (§63, CODING_STANDARDS 1.6), which is what every refusal below is for.
 *
 * **This is the boundary §21.4 exists to keep, in both directions.** A
 * permission carried in an organization token can never authorize a
 * platform-scoped operation, and the reverse must not become a back door
 * either: what follows is a platform-scoped operation *naming* an
 * organization, not a municipal administrator's operation with the tenant
 * swapped out. `PlatformContext` is the first argument for that reason —
 * `platformRoute` is the only thing that constructs one, and it refuses a
 * request carrying a tenant or an organization before the handler runs.
 *
 * Everything else is deliberately the same code the municipal surface uses.
 * `issueOrganizationInvitation` already takes an organization id rather than a
 * tenant, `invitationLandingUrl` already takes a hostname, and the scope is
 * recorded on the same `pending_invitations` row and applied by the same
 * webhook (§16.3, ADR-0005, ADR-0017). A second mechanism would be a second
 * place for the mirror's only writer to look.
 */

/**
 * The municipality this invitation is for, once it has been proved to be one
 * that can receive an invitation at all.
 *
 * A separate type from `InvitableMunicipality` because it has been narrowed:
 * both nullable fields are known, so the caller needs no assertion and cannot
 * invite into a municipality with a hostname of `undefined`.
 */
export type InvitationTarget = {
  readonly id: string;
  readonly name: string;
  readonly clerkOrgId: string;
  readonly hostname: string;
};

/**
 * The four things a named municipality must be, checked before anything is
 * sent (#68).
 *
 * Every refusal is field-level against `municipalityId` (§85, ADR-0015),
 * because the correction is to the municipality the actor picked, and each one
 * says *which* requirement is missing rather than a single "cannot invite
 * there". They are different operator actions: finish provisioning the
 * organization (`db:mirror:reconcile`'s own refusal), or assign the tenant a
 * subdomain. A message that did not distinguish them would send an operator to
 * the wrong screen.
 *
 * That is a disclosure this surface can afford and the municipal one could not:
 * the actor holds §21.4's grant over every municipality, so telling them the
 * state of one is telling them nothing they may not already read from the
 * register (§15, CODING_STANDARDS 7.2 are about another *tenant's* records).
 *
 * `NOT_FOUND` for an id naming nothing, rather than a field message: a platform
 * administrator naming a municipality that does not exist has not made a typo
 * in a form field they can see — the register they picked from does not offer
 * one — so it is a missing resource rather than an invalid input.
 */
export async function requireInvitableMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  municipalityId: string,
): Promise<InvitationTarget> {
  const municipality = await findInvitableMunicipality(context, db, municipalityId);

  if (municipality === null) {
    throw new AppError("NOT_FOUND", {
      detail: "No municipality has that id",
      logFields: { municipalityId },
    });
  }

  return requireUsable(municipality);
}

/**
 * The three state checks, on a municipality that exists.
 *
 * Separate from the lookup so the rule is testable without a database
 * (CODING_STANDARDS 8.1), and so the order is visible: archived first, because
 * a withdrawn municipality's missing hostname is not the thing to report.
 */
function requireUsable(municipality: InvitableMunicipality): InvitationTarget {
  const { id, name, status, clerkOrgId, hostname } = municipality;

  if (status === "ARCHIVED") {
    throw refusal(
      id,
      "The municipality named by a platform invitation is archived",
      { status },
      `${name} has been archived, so nobody can be invited into it.`,
    );
  }

  if (clerkOrgId === null) {
    throw refusal(
      id,
      "The municipality named by a platform invitation has no Clerk organization",
      { status },
      `${name} has no Clerk organization yet, so there is nothing to invite anybody to. Finish provisioning it first.`,
    );
  }

  if (hostname === null) {
    throw refusal(
      id,
      "The municipality named by a platform invitation has no hostname",
      { status },
      `${name} has no hostname yet, so an invitation would have nowhere to send them. Assign it a subdomain first.`,
    );
  }

  return { id, name, clerkOrgId, hostname };
}

function refusal(
  municipalityId: string,
  detail: string,
  logFields: Record<string, unknown>,
  message: string,
): AppError {
  return new AppError("VALIDATION_FAILED", {
    detail,
    logFields: { municipalityId, ...logFields },
    fieldErrors: { municipalityId: message },
  });
}

/**
 * What §46 records about a platform-initiated invitation.
 *
 * The municipal invitation's four values, plus the one thing that makes this
 * row distinguishable from that one on the same municipality's trail: the
 * platform actor's own Clerk id. The *capacity* is the row's `actor_role`,
 * which `platformAuditContext` snapshots as `super_admin`, and `actor_id` is
 * null because a platform actor has no mirror row to name (§20.2) — so without
 * this value the trail would show an event with a role and no author.
 *
 * The action stays `user.invited`. It is the same event in §37's vocabulary —
 * somebody was let into this municipality — and a second action name would make
 * "who let this person in" two greps instead of one. What differs is the
 * capacity, and the capacity is on the row.
 */
function auditableValues(
  invitation: IssuedInvitation,
  barangayId: string | null,
  platformActorClerkUserId: string,
) {
  return {
    emailAddress: invitation.emailAddress,
    role: invitation.role,
    barangayId,
    clerkInvitationId: invitation.id,
    invitedByPlatformActor: platformActorClerkUserId,
  };
}

/**
 * Invites one person into a named municipality, records the scope chosen for
 * them, and records that a platform administrator chose it (§21.4, §56.1, §46).
 *
 * The order is `./invitation.ts`'s, and for its reasons: everything refusable
 * is refused before Clerk is asked for anything, because an invitation Clerk
 * has accepted cannot be un-sent by rolling a Postgres transaction back. Then
 * Clerk, then the two MICS rows in one transaction, so a scope cannot survive
 * without the trail that says who chose it.
 *
 * What this adds ahead of Clerk is the table-side duplicate check. The
 * municipal route's is Clerk-side — `hasPendingInvitation`, inside
 * `issueOrganizationInvitation` — and it answers a different question: whether
 * Clerk holds a pending invitation, not whether a municipal administrator has a
 * live *scope* recorded for this address. Both run, and the table-side one is
 * decided by the partial unique index rather than by the read: the read exists
 * to name the outstanding invitation in the message, and the constraint is what
 * makes the refusal a guarantee (ADR-0015).
 *
 * A live municipal invitation is refused rather than taken over, and there is
 * no override on this surface. Retiring it would replace a scope the
 * municipality recorded with one nobody there chose, and their own screen would
 * then explain an access with no author. Clearing an outstanding invitation
 * stays the municipality's action, or a revoke in Clerk — which
 * `organizationInvitation.revoked` already retires (ADR-0017).
 */
export async function invitePlatformUser(
  context: PlatformContext,
  db: SchemaDatabase,
  issue: OrganizationInvitationIssuer,
  target: InvitationTarget,
  request: Omit<InvitationRequest, "clerkOrgId">,
  scope: InvitedScope,
): Promise<IssuedInvitation> {
  const now = new Date();

  // Against the rows of the municipality that was *resolved*, never of one an
  // id claimed: `target` is `requireInvitableMunicipality`'s output and cannot
  // be built any other way (§63, CODING_STANDARDS 1.6).
  await requirePlatformScopableBarangay(db, target.id, {
    role: request.role,
    ...scope,
  });

  const outstanding = await findLivePendingInvitation(
    db,
    target.id,
    request.emailAddress,
    now,
  );

  if (outstanding !== null) {
    throw outstandingInvitationError(outstanding.expiresAt);
  }

  const outcome = await issue({ ...request, clerkOrgId: target.clerkOrgId });

  if (outcome.kind !== "ISSUED") {
    throw alreadyInvolvedError(outcome.kind, target.name);
  }

  const { invitation } = outcome;

  try {
    await db.transaction(async (tx) => {
      /*
       * The named municipality's housekeeping, and it runs *first* here where
       * the municipal path runs it last (ADR-0017).
       *
       * The order is load-bearing rather than tidy, because the refusal below
       * depends on it. `pending_invitations_live_address_key` is partial on
       * `resolved_at is null` and is *not* bounded by the expiry, while
       * `findLivePendingInvitation` is — so an expired, unresolved row would
       * pass the read, let the invitation be issued, and then collide with the
       * index, reporting an outstanding invitation that in fact lapsed. The
       * municipal path never meets that, because its delete-a-superseded-row
       * step absorbs it; this path deliberately has no such step, so the stale
       * row has to go some other way.
       *
       * Pruning it here is that way, and it says nothing new: an expired row
       * already scopes nobody, because every read of the table is bounded by
       * `expires_at`. What is left with `resolved_at is null` afterwards is
       * exactly the live invitations — so the constraint firing means a
       * genuinely live one, and the message it is reported with is true.
       */
      await prunePendingInvitationsIn(tx, target.id, now);

      await insertPlatformPendingInvitation(tx, {
        municipalityId: target.id,
        clerkInvitationId: invitation.id,
        emailAddress: invitation.emailAddress,
        role: invitation.role,
        barangayId: scope.barangayId,
        platformActorClerkUserId: context.clerkUserId,
        expiresAt: invitation.expiresAt,
      });

      await writeAuditLog(
        // The municipality the event happened *to*, which is the named one:
        // §46's trail is read per tenant, and an invitation into San Roque
        // belongs on San Roque's. `actorRole` is `super_admin`, which is the
        // capacity §21.4 gives this actor and the whole of what distinguishes
        // this row from a municipal administrator's.
        platformAuditContext(context, target.id),
        tx,
        {
          entityType: USER_INVITATION_ENTITY_TYPE,
          // Null, for `./invitation.ts`'s reason: `audit_logs.entity_id` is a
          // MICS uuid (ADR-0003) and an organization invitation has no MICS row.
          entityId: null,
          // Null, even when a barangay was chosen: §46's column is the scope
          // the event happened in, and nobody is in that barangay yet.
          barangayId: null,
          action: USER_INVITED,
          diff: buildAuditDiff(
            null,
            auditableValues(invitation, scope.barangayId, context.clerkUserId),
          ),
        },
      );
    });
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      /*
       * The live-address index, on a row the prune above did not clear — so a
       * genuinely live invitation, landed between the read above and this
       * write. That is the window a read-then-write always has, closed here by
       * the constraint rather than left open (ADR-0015), and reported as the
       * same field answer the read produces because it is the same refusal.
       *
       * Clerk has issued an invitation by now and cannot un-issue it, so the
       * log names the outstanding one for an operator to revoke, exactly as the
       * fault below does. That is the honest cost of the two systems, and it is
       * a race a human has to lose to: the alternative is retiring the
       * municipality's own row, which is the thing this refusal exists to
       * prevent.
       */
      throw outstandingInvitationError(null, {
        clerkInvitationId: invitation.id,
        clerkOrgId: target.clerkOrgId,
        municipalityId: target.id,
      });
    }

    throw new AppError("INTERNAL_ERROR", {
      detail: "The invitation was issued in Clerk and its MICS rows were not written",
      logFields: {
        clerkInvitationId: invitation.id,
        clerkOrgId: target.clerkOrgId,
        municipalityId: target.id,
        barangayId: scope.barangayId,
        platformActor: context.clerkUserId,
      },
      cause,
    });
  }

  return invitation;
}

/**
 * The refusal for an address the municipality has already invited (#68's
 * decision 1).
 *
 * On `emailAddress` and not on `municipalityId`, because the address is what
 * has to change — or what somebody has to go and revoke. `VALIDATION_FAILED`
 * rather than `CONFLICT` for `./invitation.ts`'s reason: a bare conflict is
 * reported to a form as "reload and try again", which is neither true nor
 * useful here.
 *
 * The expiry is named when it is known, because it is the operator's next
 * question: an invitation lapsing tomorrow is worth waiting out, and one
 * lapsing in a fortnight is worth a conversation with the municipality.
 * `null` is the constraint's own refusal, which knows a row is there and cannot
 * name it — the sentence stays true and simply says less.
 */
function outstandingInvitationError(
  expiresAt: Date | null,
  /** What an operator would need to revoke a Clerk invitation already sent. */
  logFields: Record<string, unknown> = {},
): AppError {
  const until =
    expiresAt === null
      ? ""
      : ` It lapses on ${expiresAt.toISOString().slice(0, 10)}.`;

  return new AppError("VALIDATION_FAILED", {
    detail: "The municipality already has a live invitation for this address",
    logFields: { refusalReason: "MUNICIPAL_INVITATION_OUTSTANDING", ...logFields },
    fieldErrors: {
      emailAddress:
        "This municipality already has an invitation waiting for this address, " +
        "and a platform invitation does not replace it. Ask them to revoke it first." +
        until,
    },
  });
}

/**
 * Clerk's own two refusals, said in the platform's vocabulary.
 *
 * The municipality is named, which the municipal surface's version cannot do
 * and does not need to: an administrator there is looking at one municipality,
 * and a platform administrator is looking at a register of them.
 */
function alreadyInvolvedError(
  kind: "ALREADY_A_MEMBER" | "ALREADY_INVITED",
  municipalityName: string,
): AppError {
  const message =
    kind === "ALREADY_A_MEMBER"
      ? `${municipalityName} already has a member with this address.`
      : `${municipalityName} already has an invitation waiting for this address. Revoke it before sending another.`;

  return new AppError("VALIDATION_FAILED", {
    detail: `The platform invitation was refused: ${kind}`,
    logFields: { refusalReason: kind },
    fieldErrors: { emailAddress: message },
  });
}
