import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { barangays, municipalities, systemSettings, users } from "@/db/schema";
import type { ClerkMembershipReader } from "@/modules/users/clerk-memberships";
import { reconcileMunicipalityMirror } from "@/modules/users/reconciliation";
import {
  findMunicipalityForReconciliation,
  listReconcilableMunicipalities,
} from "@/modules/users/repository";
import { resolveReconciliationTarget } from "@/modules/users/reconciliation-plan";

import { closeClient, testDb } from "../helpers/db";

/**
 * Ticket #62 (PRD §16.2, §16.3, §22.1, §47, §56.2, ADR-0005): the repair for
 * the webhooks that never arrived.
 *
 * Driven at the module seam with the real database, the committed migrations
 * and the webhook's own upsert — the only stand-in is Clerk itself, injected as
 * a `ClerkMembershipReader`. That is what makes the idempotence claim provable:
 * the second run has to write nothing against real rows, and "nothing" is
 * asserted as an untouched `updated_at`, not as a report that says zero.
 *
 * The two invariants the ticket is most anxious about are here as denials rather
 * than as approvals (CODING_STANDARDS 8.2): a barangay assignment survives a
 * reconciliation, and a MICS-deactivated user is not returned to active by the
 * command meant to repair the mirror.
 */

const db = testDb();

const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_ORG = "org_2sanroque";

/** Clerk's `updated_at`, in the past, so the ordering guard lets a repair land. */
const CLERK_STAMP = new Date("2026-03-01T09:00:00.000Z");
/** Older still — what a mirror row left behind by a lost webhook would hold. */
const STALE_STAMP = new Date("2026-01-01T09:00:00.000Z");

let exampleCityId = "";
let sanRoqueId = "";
let barangayId = "";

/** A Clerk that returns exactly what a case asks it to. */
function clerkHolding(
  memberships: readonly { clerkUserId: string; role: string; updatedAt?: Date }[],
  { withoutUserData = 0 }: { withoutUserData?: number } = {},
): ClerkMembershipReader {
  return async () => ({
    memberships: memberships.map((membership) => ({
      clerkUserId: membership.clerkUserId,
      role: membership.role,
      updatedAt: membership.updatedAt ?? CLERK_STAMP,
    })),
    observedAt: new Date("2026-06-01T09:00:00.000Z"),
    withoutUserData,
  });
}

function municipality(id: string, clerkOrgId: string) {
  return { id, name: "Example City", clerkOrgId };
}

async function seedMirrorRow(overrides: {
  municipalityId: string;
  clerkOrgId: string;
  clerkUserId: string;
  role: string;
  status?: "ACTIVE" | "INACTIVE";
  lastEventAt?: Date;
  barangayId?: string | null;
}): Promise<void> {
  await db.insert(users).values({
    municipalityId: overrides.municipalityId,
    clerkOrgId: overrides.clerkOrgId,
    clerkUserId: overrides.clerkUserId,
    role: overrides.role,
    status: overrides.status ?? "ACTIVE",
    lastEventAt: overrides.lastEventAt ?? STALE_STAMP,
    barangayId: overrides.barangayId ?? null,
  });
}

/**
 * Read with no tenant predicate, which this suite may do and `src/` may not
 * (CODING_STANDARDS 1.2): the assertions are about the whole table, including
 * that reconciling one municipality left the other's rows alone.
 */
async function mirroredRow(clerkOrgId: string, clerkUserId: string) {
  const [row] = await db
    .select()
    .from(users)
    .where(and(eq(users.clerkOrgId, clerkOrgId), eq(users.clerkUserId, clerkUserId)))
    .limit(1);

  return row;
}

const allRows = () => db.select().from(users);

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");

  await db.execute(sql`truncate table ${municipalities}, ${systemSettings} cascade`);
  await seed(db);

  const [sanRoque, exampleCity] = await Promise.all(
    DEMO_MUNICIPALITIES.map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode!));

      return row!.id;
    }),
  );

  sanRoqueId = sanRoque!;
  exampleCityId = exampleCity!;

  // The seed leaves `clerk_org_id` null; the reconciliation resolves its
  // organization through exactly that column, and refuses without it.
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  const [barangay] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, exampleCityId))
    .limit(1);

  barangayId = barangay!.id;
});

afterAll(async () => {
  await closeClient(db);
});

describe("a membership the mirror has no row for", () => {
  it("gets one, in the municipality that claims the organization", async () => {
    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_new", role: "org:barangay_employee" }]),
      { apply: true },
    );

    expect(report.results).toEqual([
      {
        step: {
          kind: "CREATE",
          clerkUserId: "user_new",
          role: "org:barangay_employee",
          eventAt: CLERK_STAMP,
        },
        outcome: "APPLIED",
      },
    ]);

    expect(await mirroredRow(EXAMPLE_CITY_ORG, "user_new")).toMatchObject({
      municipalityId: exampleCityId,
      role: "org:barangay_employee",
      status: "ACTIVE",
      // §56.1: a newly accepted member has a role and no barangay.
      barangayId: null,
      lastEventAt: CLERK_STAMP,
    });
  });
});

describe("a role the mirror has wrong", () => {
  it("is corrected toward Clerk, and the stamp moves with it", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_a",
      role: "org:barangay_employee",
    });

    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_a", role: "org:municipal_admin" }]),
      { apply: true },
    );

    expect(report.results.map(({ outcome }) => outcome)).toEqual(["APPLIED"]);
    expect(await mirroredRow(EXAMPLE_CITY_ORG, "user_a")).toMatchObject({
      role: "org:municipal_admin",
      lastEventAt: CLERK_STAMP,
    });
  });

  /**
   * The ordering guard, which the reconciliation shares with the webhook rather
   * than restating: a row already holding a newer event is not overwritten by a
   * repair planned off an older read, and the report says `SUPERSEDED` rather
   * than claiming a write it did not make.
   */
  it("is left alone when the row already holds a newer event", async () => {
    const newer = new Date("2026-05-01T09:00:00.000Z");

    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_a",
      role: "org:municipal_admin",
      lastEventAt: newer,
    });

    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([
        { clerkUserId: "user_a", role: "org:barangay_employee", updatedAt: CLERK_STAMP },
      ]),
      { apply: true },
    );

    expect(report.results.map(({ outcome }) => outcome)).toEqual(["SUPERSEDED"]);
    expect(await mirroredRow(EXAMPLE_CITY_ORG, "user_a")).toMatchObject({
      role: "org:municipal_admin",
      lastEventAt: newer,
    });
  });
});

describe("a membership Clerk no longer has", () => {
  it("is closed out by status rather than deleted", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_gone",
      role: "org:barangay_employee",
      barangayId,
    });

    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([]),
      { apply: true },
    );

    expect(report.results.map(({ step }) => step.kind)).toEqual(["CLOSE_OUT"]);

    const row = await mirroredRow(EXAMPLE_CITY_ORG, "user_gone");

    // The row survives: §46 needs the actor's role at the time of an action long
    // after they have gone (§47, CODING_STANDARDS 4.5).
    expect(row).toMatchObject({
      status: "INACTIVE",
      role: "org:barangay_employee",
      // And its barangay survives with it — a close-out is not an unassignment.
      barangayId,
    });
  });
});

describe("what the reconciliation must not write", () => {
  /** §22.1: the barangay is MICS's, and Clerk has never heard of it. */
  it("never clears users.barangay_id", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_a",
      role: "org:barangay_employee",
      barangayId,
    });

    await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_a", role: "org:municipal_admin" }]),
      { apply: true },
    );

    expect(await mirroredRow(EXAMPLE_CITY_ORG, "user_a")).toMatchObject({
      role: "org:municipal_admin",
      barangayId,
    });
  });

  /**
   * §56.2, and the failure that would turn a repair tool into a way to
   * reinstate a closed account: MICS deactivated the user and the Clerk revoke
   * (or its webhook) did not land, so Clerk still lists the membership.
   */
  it("never returns a MICS-deactivated user to active", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_off",
      role: "org:barangay_employee",
      status: "INACTIVE",
    });

    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_off", role: "org:municipal_admin" }]),
      { apply: true },
    );

    expect(report.notices).toEqual([
      { kind: "CLERK_HAS_A_CLOSED_MEMBERSHIP", clerkUserId: "user_off" },
    ]);
    expect(await mirroredRow(EXAMPLE_CITY_ORG, "user_off")).toMatchObject({
      // The role is Clerk's and converges; the status is MICS's and does not.
      role: "org:municipal_admin",
      status: "INACTIVE",
    });
  });

  it("leaves another municipality's rows alone", async () => {
    await seedMirrorRow({
      municipalityId: sanRoqueId,
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_elsewhere",
      role: "org:barangay_employee",
    });

    await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([]),
      { apply: true },
    );

    expect(await mirroredRow(SAN_ROQUE_ORG, "user_elsewhere")).toMatchObject({
      status: "ACTIVE",
      lastEventAt: STALE_STAMP,
    });
  });
});

describe("running it twice", () => {
  /** The idempotence acceptance criterion, asserted on the rows and not on the report. */
  it("writes nothing the second time", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_a",
      role: "org:barangay_employee",
      barangayId,
    });
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_gone",
      role: "org:barangay_employee",
    });

    const clerk = clerkHolding([
      { clerkUserId: "user_a", role: "org:municipal_admin" },
      { clerkUserId: "user_new", role: "org:barangay_employee" },
    ]);
    const target = municipality(exampleCityId, EXAMPLE_CITY_ORG);

    const first = await reconcileMunicipalityMirror(db, target, clerk, { apply: true });

    expect(first.results.map(({ step }) => step.kind).sort()).toEqual([
      "CLOSE_OUT",
      "CONVERGE_ROLE",
      "CREATE",
    ]);

    const converged = await allRows();
    const second = await reconcileMunicipalityMirror(db, target, clerk, { apply: true });

    expect(second.steps).toEqual([]);
    expect(second.results).toEqual([]);
    expect(second.convergedCount).toBe(3);

    // Not merely "the report said nothing": every column, `updated_at`
    // included, is byte-for-byte what the first run left. An executor that
    // re-upserted the same values would pass the report assertion and fail here.
    expect(await allRows()).toEqual(converged);
  });
});

describe("a dry run", () => {
  it("plans the same steps and writes none of them", async () => {
    await seedMirrorRow({
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_a",
      role: "org:barangay_employee",
    });

    const before = await allRows();
    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_a", role: "org:municipal_admin" }]),
      { apply: false },
    );

    expect(report.applied).toBe(false);
    expect(report.steps.map(({ kind }) => kind)).toEqual(["CONVERGE_ROLE"]);
    // No invented outcomes: a run that wrote nothing knows nothing about what
    // the ordering guard would have decided.
    expect(report.results).toEqual([]);
    expect(await allRows()).toEqual(before);
  });
});

describe("Clerk memberships with no public user data", () => {
  it("are reported rather than guessed at, and the rest still reconciles", async () => {
    const report = await reconcileMunicipalityMirror(
      db,
      municipality(exampleCityId, EXAMPLE_CITY_ORG),
      clerkHolding([{ clerkUserId: "user_new", role: "org:barangay_employee" }], {
        withoutUserData: 2,
      }),
      { apply: true },
    );

    expect(report.notices).toEqual([{ kind: "MEMBERSHIPS_WITHOUT_USER_DATA", count: 2 }]);
    expect(report.results.map(({ outcome }) => outcome)).toEqual(["APPLIED"]);
  });
});

describe("choosing what to reconcile", () => {
  it("refuses a municipality with no clerk_org_id rather than inventing one", async () => {
    await db
      .update(municipalities)
      .set({ clerkOrgId: null })
      .where(eq(municipalities.id, exampleCityId));

    expect(
      resolveReconciliationTarget(
        exampleCityId,
        await findMunicipalityForReconciliation(db, exampleCityId),
      ),
    ).toEqual({
      kind: "REFUSED",
      municipalityId: exampleCityId,
      reason: "NO_CLERK_ORGANIZATION",
    });
  });

  it("refuses an id no municipality has", async () => {
    const absent = "00000000-0000-7000-8000-000000000000";

    expect(
      resolveReconciliationTarget(absent, await findMunicipalityForReconciliation(db, absent)),
    ).toEqual({ kind: "REFUSED", municipalityId: absent, reason: "NO_SUCH_MUNICIPALITY" });
  });

  it("selects only the municipalities that have an organization", async () => {
    await db
      .update(municipalities)
      .set({ clerkOrgId: null })
      .where(eq(municipalities.id, sanRoqueId));

    const reconcilable = await listReconcilableMunicipalities(db);

    expect(reconcilable.map(({ id }) => id)).toEqual([exampleCityId]);
  });
});
