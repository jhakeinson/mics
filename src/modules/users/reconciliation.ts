import type { SchemaDatabase } from "@/db/client";

import type { ClerkMembershipReader } from "./clerk-memberships";
import {
  planMirrorReconciliation,
  type MirrorReconciliationNotice,
  type MirrorReconciliationStep,
} from "./reconciliation-plan";
import {
  closeOutMirroredMembership,
  convergeMirroredMembership,
  listMirroredMemberships,
  type ReconciledMembership,
} from "./repository";

/**
 * The repair (#62): re-read a municipality's Clerk organization and converge
 * the mirror on it.
 *
 * The mirror's only writer is a webhook (#58), so a period of webhook loss — an
 * outage, a bad deploy, a signing secret rotated at the wrong moment — leaves
 * the mirror quietly behind Clerk with nothing in the application noticing.
 * ADR-0005 named that gap and left it open; this closes it, for an operator with
 * a command line rather than for a request.
 *
 * Not a route handler, and `tests/unit/mirror-reconciliation-boundary.test.ts`
 * is what keeps it from becoming one. It takes a municipality id that no
 * hostname vouched for, and it is the one thing in the codebase that can write
 * a mirror row without a signed Clerk delivery behind it; reachable from a
 * session it would be both of CODING_STANDARDS 1.1's failure modes at once.
 *
 * Writes go through `convergeMirroredMembership` and
 * `closeOutMirroredMembership`, which are the webhook's own upsert with its own
 * ordering guard — one place knows how a mirror row is built. Nothing here is
 * wrapped in a transaction, and that is deliberate rather than an oversight of
 * CODING_STANDARDS 4.2: there is no audit row to commit alongside (the webhook
 * writes none either — the mirror is a read model, and §46 audits the actions
 * that *use* it), each step is a single statement, and a run interrupted
 * half-way is finished by the next one because the plan is recomputed from
 * scratch. The report is the record.
 */

/**
 * What one step did.
 *
 * `SUPERSEDED` is the ordering guard firing, and it is a normal outcome rather
 * than a failure: the plan is computed from a read, so a webhook that lands
 * between the read and the write leaves the row holding a newer event, and the
 * repair correctly does nothing. Reported separately from the applied steps so
 * the report never claims a write it did not make.
 */
export type MirrorStepOutcome = "APPLIED" | "SUPERSEDED";

export type MirrorStepResult = {
  readonly step: MirrorReconciliationStep;
  readonly outcome: MirrorStepOutcome;
};

/**
 * One municipality's run, in enough detail to tell a repair from a surprise.
 *
 * The steps are carried whole rather than counted, because the counts are the
 * part an operator cannot act on: "one role corrected" is a repair, and
 * "`org:barangay_staff` → `org:municipal_admin` for a user nobody promoted" is
 * an incident, and only the second reading is available if the step survives.
 */
export type MunicipalityMirrorReport = {
  readonly municipalityId: string;
  readonly municipalityName: string;
  readonly clerkOrgId: string;
  readonly membershipsRead: number;
  readonly convergedCount: number;
  /** The plan, whether or not it was executed. */
  readonly steps: readonly MirrorReconciliationStep[];
  /**
   * What each step did, in plan order — and empty on a dry run.
   *
   * Empty rather than a list of assumed `APPLIED`s: a step's outcome is what
   * the ordering guard decided, which a run that wrote nothing does not know.
   * `applied` below is how a reader tells "no steps" from "not executed".
   */
  readonly results: readonly MirrorStepResult[];
  readonly applied: boolean;
  readonly notices: readonly MirrorReconciliationNotice[];
};

export type ReconcilableMunicipality = {
  readonly id: string;
  readonly name: string;
  readonly clerkOrgId: string;
};

/**
 * Reconciles one municipality, and writes only when `apply` is set.
 *
 * The dry run plans exactly what the applying run plans — the two differ in
 * whether the steps are executed, not in how they are computed, so the plan an
 * operator read is the plan that runs.
 *
 * Steps run serially and in plan order, so a failure names the step it failed
 * on and leaves the rest unattempted rather than half-applied in an order
 * nobody can reconstruct. Creates and role corrections come before close-outs
 * (`planMirrorReconciliation`), so an interrupted run has repaired what Clerk
 * still has before it starts closing out what Clerk no longer does.
 */
export async function reconcileMunicipalityMirror(
  db: SchemaDatabase,
  municipality: ReconcilableMunicipality,
  readMemberships: ClerkMembershipReader,
  { apply }: { readonly apply: boolean },
): Promise<MunicipalityMirrorReport> {
  const { memberships, observedAt, withoutUserData } = await readMemberships(
    municipality.clerkOrgId,
  );
  const mirrored = await listMirroredMemberships(db, municipality.id);

  const plan = planMirrorReconciliation({
    clerkOrgId: municipality.clerkOrgId,
    memberships,
    mirrored,
    observedAt,
  });

  const results: MirrorStepResult[] = [];

  if (apply) {
    for (const step of plan.steps) {
      results.push({ step, outcome: await execute(db, municipality, step) });
    }
  }

  return {
    municipalityId: municipality.id,
    municipalityName: municipality.name,
    clerkOrgId: municipality.clerkOrgId,
    membershipsRead: memberships.length,
    convergedCount: plan.convergedCount,
    steps: plan.steps,
    results,
    applied: apply,
    notices:
      withoutUserData > 0
        ? [
            ...plan.notices,
            { kind: "MEMBERSHIPS_WITHOUT_USER_DATA", count: withoutUserData } as const,
          ]
        : plan.notices,
  };
}

async function execute(
  db: SchemaDatabase,
  municipality: ReconcilableMunicipality,
  step: MirrorReconciliationStep,
): Promise<MirrorStepOutcome> {
  const membership: ReconciledMembership = {
    // The organization is the one being reconciled, never one read off a step:
    // a step names a user within the organization the caller resolved, and the
    // mirror is keyed on the pair.
    clerkOrgId: municipality.clerkOrgId,
    clerkUserId: step.clerkUserId,
    role: step.role,
    eventAt: step.eventAt,
  };

  const applied =
    step.kind === "CLOSE_OUT"
      ? await closeOutMirroredMembership(db, municipality.id, membership)
      : await convergeMirroredMembership(db, municipality.id, membership);

  return applied ? "APPLIED" : "SUPERSEDED";
}
