import type { MirroredStatus } from "./membership-event";

/**
 * The difference between the memberships a Clerk organization has and the rows
 * the mirror holds for it, computed as data (#62, PRD §16.2, §16.3, ADR-0005).
 *
 * Pure, and free of both Clerk and the database, so everything that could be
 * wrong about *which* writes to make is testable without either
 * (CODING_STANDARDS 8.1). `reconciliation.ts` is the half that reads the two
 * sides and executes the steps.
 *
 * The direction is one-way. Clerk owns the membership and the role, so those
 * are what converge; `barangay_id` (§22.1) and `users.status` (§56.2) are
 * MICS's own and are named below as things the plan deliberately never asks to
 * be written. Idempotence is therefore a property of the plan rather than of
 * the executor: against a converged mirror it holds no steps at all, which is
 * what makes "a second run writes nothing" literally true instead of "a second
 * run writes the same values again".
 */

/** A membership as Clerk has it, narrowed to the two facts Clerk owns. */
export type ClerkMembership = {
  readonly clerkUserId: string;
  readonly role: string;
  /**
   * Clerk's own `updated_at` for the membership — the same field the webhook
   * reads into `MembershipEvent.eventAt`, and for the same reason: it is what
   * the ordering guard compares, so a repair carries the stamp of the change it
   * is repairing rather than the stamp of the repair.
   */
  readonly updatedAt: Date;
};

/** A mirror row as it stands, narrowed to what the comparison needs. */
export type MirroredMembership = {
  readonly clerkOrgId: string;
  readonly clerkUserId: string;
  readonly role: string;
  readonly status: MirroredStatus;
  readonly lastEventAt: Date;
};

/**
 * One write to make, and the `eventAt` to make it with.
 *
 * `CREATE` and `CONVERGE_ROLE` go through the writer that leaves `status`
 * alone on an existing row; `CLOSE_OUT` is the only kind that sets it, and it
 * only ever sets it to `INACTIVE`.
 */
export type MirrorReconciliationStep =
  /** Clerk has a membership the mirror has no row for — a lost `created`. */
  | {
      readonly kind: "CREATE";
      readonly clerkUserId: string;
      readonly role: string;
      readonly eventAt: Date;
    }
  /** The row's role is not the one Clerk asserts — a lost `updated`. */
  | {
      readonly kind: "CONVERGE_ROLE";
      readonly clerkUserId: string;
      readonly role: string;
      /** What the mirror held, so the report can show the correction. */
      readonly from: string;
      readonly eventAt: Date;
    }
  /**
   * Clerk no longer has a membership the mirror still holds open — a lost
   * `deleted`. Closed out by status, never deleted: §46 needs the actor's role
   * at the time of an action long after they have gone, and Phase 6's residents
   * are attributed to these rows (§47, CODING_STANDARDS 4.5).
   */
  | {
      readonly kind: "CLOSE_OUT";
      readonly clerkUserId: string;
      /** The row's own role, carried so the write is one upsert like the others. */
      readonly role: string;
      readonly eventAt: Date;
    };

/**
 * Something an operator should see that is not a write.
 *
 * The reason the report is worth reading rather than counting: every one of
 * these is a state the mirror cannot repair its way out of, so a run that
 * merely said "3 changes" would hide the case the ticket cares most about.
 */
export type MirrorReconciliationNotice =
  /**
   * Clerk has a membership the mirror holds closed: `INACTIVE` here, present
   * there.
   *
   * Named for what was *observed* rather than for a cause, because two
   * different histories produce it and this command cannot tell them apart:
   *
   * - a §56.2 deactivation whose Clerk revoke — or the webhook for it — never
   *   landed, in which case the row is right and Clerk is stale; or
   * - a member legitimately removed and later re-invited, whose
   *   `organizationMembership.created` was among the ones that never arrived,
   *   in which case Clerk is right and the row should be open.
   *
   * Reported and not repaired, and the asymmetry is deliberate: converging on
   * Clerk would repair the second at the cost of undoing the first, and
   * reinstating a closed account is the worse of the two failures by far. So a
   * human decides — re-revoke in Clerk, or reactivate in MICS through §56's
   * surface. Neither is a mirror repair, which is why this is a notice and not
   * a step.
   */
  | { readonly kind: "CLERK_HAS_A_CLOSED_MEMBERSHIP"; readonly clerkUserId: string }
  /**
   * A mirror row for this municipality under some *other* organization id.
   *
   * Left alone rather than closed out. The mirror is keyed on Clerk's own pair
   * (`users_clerk_org_id_clerk_user_id_key`), and an organization remapped to
   * another municipality is a migration, not a reconciliation — the same
   * reason `municipality_id` is absent from the webhook's upsert. Closing these
   * out would look like a repair and would be a deactivation of everyone the
   * previous organization held.
   */
  | { readonly kind: "ROWS_UNDER_ANOTHER_ORGANIZATION"; readonly count: number }
  /**
   * Clerk returned memberships with no public user data, and so no user id to
   * key a mirror row on — see `ClerkOrganizationMemberships.withoutUserData`.
   *
   * Raised by the reader rather than by `planMirrorReconciliation`, which never
   * sees them: they cannot be planned for, and the rest of the organization
   * still can. In the union because it belongs to the same report.
   */
  | { readonly kind: "MEMBERSHIPS_WITHOUT_USER_DATA"; readonly count: number };

export type MirrorReconciliationPlan = {
  readonly steps: readonly MirrorReconciliationStep[];
  readonly notices: readonly MirrorReconciliationNotice[];
  /** Memberships whose row already says what Clerk says — the quiet majority. */
  readonly convergedCount: number;
};

export type MirrorReconciliationInput = {
  /** The organization being reconciled, which scopes the rows in play. */
  readonly clerkOrgId: string;
  readonly memberships: readonly ClerkMembership[];
  /** Every mirror row of the municipality, under any organization id. */
  readonly mirrored: readonly MirroredMembership[];
  /**
   * When the Clerk side was read, and the `eventAt` a close-out carries.
   *
   * Not `Date.now()` at write time, deliberately. A membership created *after*
   * the read has a Clerk `updated_at` later than this, so if its `created`
   * webhook wins the race to the row, the ordering guard suppresses the
   * close-out this plan asked for — the absence we observed is stamped with the
   * moment we observed it, and a newer fact beats it. Stamping the close-out
   * with the write's own clock would beat that webhook instead and deactivate a
   * membership that exists.
   */
  readonly observedAt: Date;
};

/**
 * The plan, from the two sides and nothing else.
 *
 * Close-outs come last, after the creates and the role corrections, so an
 * interrupted run has repaired what Clerk still has before it starts removing
 * what Clerk no longer does.
 */
export function planMirrorReconciliation({
  clerkOrgId,
  memberships,
  mirrored,
  observedAt,
}: MirrorReconciliationInput): MirrorReconciliationPlan {
  const rows = new Map<string, MirroredMembership>();
  let underAnotherOrganization = 0;

  for (const row of mirrored) {
    if (row.clerkOrgId === clerkOrgId) {
      rows.set(row.clerkUserId, row);
    } else {
      underAnotherOrganization += 1;
    }
  }

  const steps: MirrorReconciliationStep[] = [];
  const notices: MirrorReconciliationNotice[] = [];
  const closeOuts: MirrorReconciliationStep[] = [];
  const inClerk = new Set<string>();
  let convergedCount = 0;

  for (const membership of memberships) {
    inClerk.add(membership.clerkUserId);

    const row = rows.get(membership.clerkUserId);

    if (row === undefined) {
      steps.push({
        kind: "CREATE",
        clerkUserId: membership.clerkUserId,
        role: membership.role,
        eventAt: membership.updatedAt,
      });
      continue;
    }

    // Reported whether or not the role also drifted: the status is the finding,
    // and the role correction below is still worth making — the role is Clerk's
    // either way, and §46 reads it off a closed-out row too.
    if (row.status === "INACTIVE") {
      notices.push({ kind: "CLERK_HAS_A_CLOSED_MEMBERSHIP", clerkUserId: row.clerkUserId });
    }

    if (row.role === membership.role) {
      convergedCount += 1;
      continue;
    }

    steps.push({
      kind: "CONVERGE_ROLE",
      clerkUserId: membership.clerkUserId,
      role: membership.role,
      from: row.role,
      eventAt: membership.updatedAt,
    });
  }

  for (const row of rows.values()) {
    // An `INACTIVE` row Clerk no longer has is already the state a close-out
    // would produce, so it is converged rather than a step. Without this the
    // command would rewrite every departed member's row on every run and could
    // never report "nothing to do".
    if (inClerk.has(row.clerkUserId)) {
      continue;
    }

    if (row.status === "INACTIVE") {
      convergedCount += 1;
      continue;
    }

    closeOuts.push({
      kind: "CLOSE_OUT",
      clerkUserId: row.clerkUserId,
      role: row.role,
      eventAt: observedAt,
    });
  }

  if (underAnotherOrganization > 0) {
    notices.push({
      kind: "ROWS_UNDER_ANOTHER_ORGANIZATION",
      count: underAnotherOrganization,
    });
  }

  return { steps: [...steps, ...closeOuts], notices, convergedCount };
}

/**
 * Why a municipality an operator named cannot be reconciled.
 *
 * `NO_CLERK_ORGANIZATION` is the ticket's refusal: a `municipalities` row
 * without a `clerk_org_id` is mid-provisioning (ADR-0005), and there is no
 * organization to read. Deriving one from the slug
 * (`municipalityOrganizationSlug`) would be inventing the tenant's second half
 * on the strength of a naming convention — the provisioning retry is what
 * finishes that, and it records the id it actually adopted.
 */
export type ReconciliationRefusal = "NO_SUCH_MUNICIPALITY" | "NO_CLERK_ORGANIZATION";

export type ReconciliationTarget =
  | {
      readonly kind: "READY";
      readonly municipality: {
        readonly id: string;
        readonly name: string;
        readonly clerkOrgId: string;
      };
    }
  | {
      readonly kind: "REFUSED";
      readonly municipalityId: string;
      readonly reason: ReconciliationRefusal;
    };

/**
 * What a named municipality resolves to, refusal and all.
 *
 * Pure and separate from the read, so the refusal is a value the command prints
 * rather than a thrown error, and is testable without a database
 * (CODING_STANDARDS 2.1, 8.1).
 */
export function resolveReconciliationTarget(
  municipalityId: string,
  row: {
    readonly id: string;
    readonly name: string;
    readonly clerkOrgId: string | null;
  } | null,
): ReconciliationTarget {
  if (row === null) {
    return { kind: "REFUSED", municipalityId, reason: "NO_SUCH_MUNICIPALITY" };
  }

  if (row.clerkOrgId === null) {
    return { kind: "REFUSED", municipalityId, reason: "NO_CLERK_ORGANIZATION" };
  }

  return { kind: "READY", municipality: { ...row, clerkOrgId: row.clerkOrgId } };
}
