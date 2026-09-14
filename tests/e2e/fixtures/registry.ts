import { randomBytes } from "node:crypto";

import type { Browser, BrowserContext } from "@playwright/test";
import { Pool } from "pg";

import { RESIDENT_REGISTRY_FLAG } from "../../../src/modules/residents/capability";
import { residentCalendarToday } from "../../../src/modules/residents/calendar";
import { latestBirthDateForAge } from "../../../src/modules/residents/classification";

import {
  actorUserId,
  municipalityIdFor,
  sessionScopeKey,
  signedInAt,
  signedInAtPlatform,
  writeMunicipalityFlag,
  type ClerkSessionConfig,
} from "./clerk-session";

/**
 * The population §48's dashboard counts, established by the run that asserts on
 * it.
 *
 * ## Why this file exists
 *
 * `pnpm db:seed` writes municipalities, barangays and nothing else — **no
 * residents at all**. Every figure on the dashboard is therefore zero on a
 * correctly set-up worktree, and a spec that asserted on one was asserting
 * either on nothing or on whatever the last person to use that database had
 * left in it. Both readings are wrong in the same direction: the bar chart
 * draws no rectangle for a zero-height bar, so #118's assertion failed
 * outright, and #117's took its empty-registry branch and proved nothing.
 *
 * So the fixture travels with the claim. What the dashboard asserts about is a
 * register this run built, in a shape chosen so that no assertion on it can be
 * vacuously true:
 *
 * - **two barangays with a population and a third with none**, so the
 *   distribution draws more than one bar, the per-barangay figures are
 *   distinguishable, and #118's "a barangay that has registered nobody is still
 *   listed, at zero" has a barangay to be about;
 * - **residents on both sides of both of §40's boundaries** — one aged exactly
 *   `minorMaxAge` and one a year older, one aged a year under `seniorMinAge`
 *   and one exactly at it — so all three of #117's groups are non-empty, the
 *   senior figure is a number a list can be compared against, and the three
 *   visibly sum to the total;
 * - **a resident registered and then edited**, so #120's two windows are both
 *   non-zero and their deliberate overlap (§48: a record registered and
 *   corrected inside the window is in both figures) is something on screen
 *   rather than something argued;
 * - **an archived record**, so #121's figure is non-zero and the list its link
 *   opens is not empty.
 *
 * ## Through the API, and why it has to be
 *
 * Every record below is registered by `POST /api/residents` as a signed-in
 * barangay actor, exactly as a clerk registers one. Two reasons, and the second
 * is not optional:
 *
 * 1. The assertions are about a page that reads its own endpoints. A fixture
 *    written past them could satisfy a figure the handler would have refused to
 *    produce.
 * 2. **Every dashboard read is a cached, tenant-tagged fetch** (ADR-0004,
 *    #113), and the only thing that invalidates one is `revalidateTenantCache`
 *    on the far side of a write. Rows appearing in the database underneath the
 *    server would leave the figures describing the registry as it was — which
 *    is the same false green this file exists to remove, arrived at from the
 *    other direction.
 *
 * ## The one thing that is not through the API
 *
 * The removal. §47 makes a resident soft-deleted and never deleted, so the
 * registry deliberately offers no way to take a record out again, and
 * `removeRegistryFixture` therefore deletes the rows it holds ids for directly.
 * That is the honest shape rather than a shortcut: it is scoped to the ids this
 * run minted, it runs after the last assertion, and it leaves §46's trail
 * alone — an audit entry is append-only and describes something that really
 * happened, so the rows about the fixture stay.
 *
 * ## What it needs of the instance
 *
 * **One** barangay actor — `E2E_BARANGAY_CLERK_USER_EMAIL`, the account
 * `resident-registration.spec.ts` already needs — and no new one. Registering
 * is a barangay's own act: the request body has no field naming a barangay, so
 * the record's is the actor's scope, and a municipality-wide administrator is
 * refused (`requireResidentRegistrar`).
 *
 * Two populated barangays out of one actor, because §56.1's assignment is what
 * decides where that actor is posted. It is moved to the first barangay, files
 * its share, is moved to the second, files the rest — and is then **put back
 * where it was found**. The assignment carries the role the mirror row already
 * holds, so `assignUserScope` writes nothing to the shared Clerk instance; only
 * `barangay_id` moves, and only for as long as this hook runs.
 *
 * Restoring it is not tidiness. The posting is shared fixture state, and
 * `resident-history.spec.ts` reads a record registered by the barangay
 * *administrator* as this *employee* and asserts a `200` — which holds only
 * while the two accounts sit in one barangay. A fixture that left this account
 * somewhere else would make that spec fail as a `404` on a page its reader is
 * entitled to, with nothing in either file to explain why.
 *
 * It is still shared state while the hook is running, and `fullyParallel` means
 * another spec file can be mid-registration as this account during it — see the
 * note on serialization in `dashboard.spec.ts`'s header.
 */

/**
 * The barangay actor this fixture registers as, or `null` when it is unset.
 *
 * Synchronous, for `clerkSessionConfig`'s reason: a spec decides whether to
 * skip when the file is loaded, and a run that signed in before discovering it
 * had nobody to register as would report a harness gap as an application fault.
 */
export function registryRegistrar(env: Partial<Record<string, string>>): string | null {
  return env.E2E_BARANGAY_CLERK_USER_EMAIL || null;
}

/** One barangay, as the fixture needs to talk about it. */
type Barangay = { readonly id: string; readonly name: string };

/**
 * What the run established, handed to the spec so its assertions can name the
 * numbers rather than rediscover them.
 *
 * The counts are the fixture's own arithmetic and not a reading of the page:
 * a spec that asked the dashboard how many seniors there are and then checked
 * the dashboard against that answer would assert nothing. They are here so an
 * assertion can say "this figure is at least what this run put there", which is
 * a claim about the page.
 */
export type RegistryFixture = {
  /** Every resident this run registered, archived ones included. */
  readonly residentIds: readonly string[];
  /** The two barangays it registered into, in the order it populated them. */
  readonly populated: readonly [Barangay, Barangay];
  /** An active barangay it deliberately left empty — #118's zero. */
  readonly empty: Barangay;
  /** How many of the registered records are still in circulation (§47). */
  readonly inCirculation: number;
  /** How many are archived, and so out of every figure but #121's. */
  readonly archived: number;
  /** §40's three groups over the records in circulation. */
  readonly minors: number;
  readonly adults: number;
  readonly seniors: number;
};

/**
 * A surname nobody in a municipality has — random letters, minted once per run.
 *
 * Random rather than derived from the clock, for the reason
 * `resident-registration.spec.ts` gives: two surnames built from one word and
 * two nearby timestamps are a trigram match over §42's threshold, so a run
 * whose municipality has duplicate detection on would be warned about the
 * previous run's fixture instead of registering its own. It also makes the
 * records this run asserts on distinguishable from a municipality's real data
 * in the database a failed run leaves them in.
 */
function surname(): string {
  return randomBytes(12)
    .toString("base64url")
    .replace(/[^A-Za-z]/g, "")
    .padEnd(10, "x")
    .slice(0, 10);
}

/** A read of `/api/*` from a member's session carries ADR-0004's scope key. */
function readUrl(path: string, scopeKey: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}scopeKey=${scopeKey}`;
}

/** `context.request`, with the refusal reported in the harness's own terms. */
async function readJson<T>(
  context: BrowserContext,
  path: string,
  scopeKey: string,
): Promise<T> {
  const response = await context.request.get(readUrl(path, scopeKey));

  if (!response.ok()) {
    throw new Error(`GET ${path} answered ${response.status()}: ${await response.text()}`);
  }

  return ((await response.json()) as { data: T }).data;
}

/**
 * One resident of the fixture, as this file describes one before it exists.
 *
 * The age rather than a date of birth, because the boundary it is chosen
 * relative to is the *municipality's* — §40's thresholds are per tenant and an
 * administrator may have moved either (§58, #76). A fixture that hard-coded
 * `2008-01-01` would classify as a minor on the default thresholds and as
 * something else on a tenant that had raised them, and the age-group assertions
 * would then fail for a reason that is not a fault in the page.
 */
type PlannedResident = {
  readonly age: number;
  /** Which of the two populated barangays it belongs to. */
  readonly barangay: 0 | 1;
  /** Archived after registration, so it leaves every figure but #121's (§47). */
  readonly archive?: true;
  /** Edited after registration, so §48's "recently updated" has a real edit. */
  readonly edit?: true;
  /**
   * §39's optional purok, exactly as it is written into the form (#123).
   *
   * Absent here means absent in the register, which is the *stated group* §49's
   * population-by-purok figure names rather than drops — so the field being
   * optional on this type is the fixture reproducing the thing under test
   * rather than a convenience.
   *
   * Two residents of barangay one share a purok spelled two ways, which is the
   * grouping rule — trimmed and case-folded — exercised in a browser rather
   * than only in SQL.
   */
  readonly purokSitio?: string;
};

/**
 * The register this run builds, in §40's own terms.
 *
 * Both boundaries are straddled with the two ages that touch them rather than
 * with comfortable ones in the middle: `minorMaxAge` is the oldest age still a
 * minor and `seniorMinAge` the youngest already a senior, so a classification
 * off by one year in either direction moves a resident between two groups and
 * breaks the sum the age-group test asserts. Ages further from the boundary
 * would leave that off-by-one undetected.
 */
function plan(minorMaxAge: number, seniorMinAge: number): readonly PlannedResident[] {
  return [
    // Barangay one: the minor/adult boundary from both sides, and a senior, so
    // all three groups are non-empty inside a single barangay's scope.
    //
    // Their puroks are #123's: two spellings of one place, so §49's chart draws
    // them as one bar, and a third resident with none recorded, so the stated
    // group is on the chart too. Whichever of the two barangays this instance's
    // clerk is posted to therefore has a purok figure worth drawing.
    { age: minorMaxAge, barangay: 0, purokSitio: "Purok 1" },
    { age: minorMaxAge + 1, barangay: 0, edit: true, purokSitio: " purok 1 " },
    { age: seniorMinAge, barangay: 0 },
    // Barangay two: the adult/senior boundary from below, and a senior well
    // past it — so the second barangay's population is neither zero nor equal
    // to the first's, and the two bars are distinguishable.
    { age: seniorMinAge - 1, barangay: 1, purokSitio: "Sitio Ilaya" },
    { age: seniorMinAge + 5, barangay: 1 },
    // And #121's: registered like the rest, then withdrawn, so it is out of the
    // total, out of the distribution and out of both activity figures while
    // being the whole of the archived one.
    { age: minorMaxAge + 10, barangay: 0, archive: true },
  ];
}

/**
 * Establishes the population, and answers with what it established.
 *
 * `resident_registry` is switched on for the duration and off again at the end,
 * as every capability this suite writes is (CODING_STANDARDS 5.2): the flag
 * defaults off for every municipality, so a run that walked away leaving it on
 * would have changed the environment it was only supposed to observe.
 * `duplicate_detection` is deliberately **not** switched on here — the fixture
 * registers several residents in quick succession and has no interest in being
 * warned about itself; the tests that need it switch it on for themselves.
 */
export async function seedRegistryFixture(
  browser: Browser,
  session: ClerkSessionConfig,
  registrar: string,
): Promise<RegistryFixture> {
  const registered: string[] = [];

  try {
    return await establish(browser, session, registrar, registered);
  } catch (thrown) {
    /*
      A seeding that got part way is still a seeding: the records it did write
      are in the tenant's figures, and `afterAll` has no fixture to remove them
      by because this never returned one. So the partial register is taken back
      out here, before the failure is re-thrown — otherwise the *next* run reads
      a municipality holding the wreckage of this one, and the accumulation is
      invisible until somebody wonders why a figure is larger than the fixture.
    */
    await removeRegistryFixture({ residentIds: registered });

    throw thrown;
  }
}

/**
 * The seeding itself, with the ids it has written so far accumulating in
 * `residentIds` — which is the caller's array rather than a return value, so a
 * failure part way through still leaves the caller holding what to remove.
 */
async function establish(
  browser: Browser,
  session: ClerkSessionConfig,
  registrar: string,
  residentIds: string[],
): Promise<RegistryFixture> {
  const platform = await signedInAtPlatform(browser, session.actor);
  // Resolved once, before the capability is written, so the switch-off in the
  // `finally` needs no second read of the platform register — and still has the
  // id when whatever it is cleaning up after was a failure.
  const municipalityId = await municipalityIdFor(platform, session.enabledHostname);

  try {
    await writeMunicipalityFlag(platform, {
      key: RESIDENT_REGISTRY_FLAG,
      municipalityId,
      environment: session.environment,
      enabled: true,
    });

    const admin = await signedInAt(browser, session.enabledHostname, session.actor);

    try {
      const scopeKey = await sessionScopeKey(admin);

      if (scopeKey === null) {
        throw new Error(
          `${session.actor} has no mirrored membership of ${session.enabledHostname}'s ` +
            "municipality, so no read of theirs resolves to a scope. " +
            "`pnpm db:mirror:reconcile --all` is the repair (docs/runbooks/e2e.md).",
        );
      }

      // The posting is read *before* the barangays are chosen, because the
      // choice depends on it: the registrar is put back where it was found, and
      // §49's barangay dashboard is then read as that account — so the unit it
      // returns to has to be one this fixture populated, not the one it
      // deliberately left empty (#122, #123).
      const posting = await postingFor(admin, scopeKey, registrar);
      const chosen = await chooseBarangays(admin, scopeKey, posting.original);
      const { populated, empty } = chosen;
      const thresholds = await classificationThresholds(admin, scopeKey);
      const lastName = surname();
      const today = residentCalendarToday();
      const planned = plan(thresholds.minorMaxAge, thresholds.seniorMinAge);

      // The id comes back paired with the entry that asked for it, so the
      // follow-up writes below act on the record they were planned for rather
      // than on whichever one happens to sit at the same index.
      const written: { resident: PlannedResident; id: string }[] = [];

      try {
        for (const [index, barangay] of populated.entries()) {
          // §56.1, applied before each barangay's share: the one actor is
          // posted to the unit about to be registered into, so which barangay a
          // record lands in is this run's decision rather than an inherited one.
          await assign(admin, posting, barangay.id);

          /*
            Signed in *after* the assignment, and once per barangay. The scope
            is resolved from the mirror row on every request, so reusing one
            session across the move would probably work — but "probably" is the
            wrong word for the thing that decides which barangay six records are
            filed into, and the cost is the sign-in this loop was going to make
            anyway.
          */
          const tenant = await signedInAt(browser, session.enabledHostname, registrar);

          try {
            for (const resident of planned.filter((entry) => entry.barangay === index)) {
              const id = await register(tenant, {
                firstName: `Fixture${written.length + 1}`,
                lastName,
                dateOfBirth: latestBirthDateForAge(today, resident.age),
                // Spread rather than passed as `undefined`, so a resident
                // planned without one sends no `purokSitio` key at all — which
                // is what §39's optional field absent actually looks like.
                ...(resident.purokSitio === undefined
                  ? {}
                  : { purokSitio: resident.purokSitio }),
              });

              written.push({ resident, id });
              residentIds.push(id);
            }
          } finally {
            await tenant.close();
          }
        }
      } finally {
        /*
          And put back where it was found. The posting is shared fixture state:
          `resident-history.spec.ts` has its barangay administrator register a
          record and this same employee open it, which is a `200` only while the
          two are in one barangay — so a run that walked away having moved this
          account would leave that spec failing as a `404` on a page the reader
          is entitled to, for reasons nothing in it mentions.
        */
        await assign(admin, posting, posting.original);
      }

      // The edit and the archive are the municipality-wide administrator's:
      // both take whatever scope the actor has (§47, #74, #97), so neither
      // needs a barangay actor and neither is a second sign-in.
      for (const { resident, id } of written) {
        if (resident.edit) {
          await edit(admin, id);
        }

        if (resident.archive) {
          await archive(admin, id);
        }
      }

      const inCirculation = planned.filter((entry) => !entry.archive);

      return {
        residentIds,
        populated,
        empty,
        inCirculation: inCirculation.length,
        archived: planned.length - inCirculation.length,
        minors: inCirculation.filter((entry) => entry.age <= thresholds.minorMaxAge).length,
        adults: inCirculation.filter(
          (entry) =>
            entry.age > thresholds.minorMaxAge && entry.age < thresholds.seniorMinAge,
        ).length,
        seniors: inCirculation.filter((entry) => entry.age >= thresholds.seniorMinAge)
          .length,
      };
    } finally {
      await admin.close();
    }
  } finally {
    await writeMunicipalityFlag(platform, {
      key: RESIDENT_REGISTRY_FLAG,
      municipalityId,
      environment: session.environment,
      enabled: false,
    });
    await platform.close();
  }
}

/**
 * The three barangays this fixture needs: two to populate and one that is
 * already empty and will be left that way.
 *
 * The empty one is *verified* empty rather than assumed to be, and that is the
 * difference between an assertion and a wish. #118's criterion is that a
 * barangay which has registered nobody is still listed **at zero**, so the spec
 * asserts on the digit — and a unit that somebody had filed one resident into,
 * by hand or from another spec, would fail that as an unreadable "link not
 * visible" rather than as what it is. So the roster is read with its current
 * populations and the choice is made from them.
 *
 * Three active barangays, which is what `pnpm db:seed` creates. Fewer, or none
 * of them empty, is a fixture problem rather than a failing page and is
 * reported as one.
 */
async function chooseBarangays(
  admin: BrowserContext,
  scopeKey: string,
  /**
   * The barangay the registrar is posted to and will be restored to, when it
   * has one.
   *
   * It must end up **populated**, because §49's barangay dashboard is read as
   * that account once this fixture has put it back: a registrar returned to the
   * unit that was deliberately left empty sees a dashboard of zeros, and
   * #123's purok chart in particular renders no bar for a barangay with no
   * residents — which fails as "element not found" rather than as anything a
   * reader could act on.
   */
  registrarBarangayId: string | null,
): Promise<{ populated: readonly [Barangay, Barangay]; empty: Barangay }> {
  const { barangays } = await readJson<{
    barangays: { id: string; name: string; status: string }[];
  }>(admin, "/api/barangays", scopeKey);
  const active = barangays.filter((barangay) => barangay.status === "ACTIVE");

  if (active.length < 3) {
    throw new Error(
      `The enabled municipality has ${active.length} active barangay(s); this ` +
        "fixture needs three — two to populate and one to leave empty. " +
        "`pnpm db:seed` creates three (docs/runbooks/e2e.md).",
    );
  }

  const populations = await Promise.all(
    active.map(async (barangay) => ({
      barangay,
      total: await barangayPopulation(admin, scopeKey, barangay.id),
    })),
  );
  // The registrar's own unit is never the empty one, for the reason the
  // parameter's docstring gives. Every other empty barangay is a candidate, and
  // the first of them is taken.
  const vacant = populations.find(
    (entry) => entry.total === 0 && entry.barangay.id !== registrarBarangayId,
  );

  if (vacant === undefined) {
    throw new Error(
      "No active barangay of the enabled municipality is both empty and not " +
        "the registrar's own, so this fixture has none it can leave empty for " +
        "#118's 'a barangay that registered nobody is still listed, at zero'. " +
        "Archive or remove the registry of one, or seed a fresh municipality.",
    );
  }

  const rest = active.filter((barangay) => barangay.id !== vacant.barangay.id);

  /*
    The registrar's own unit first, so the residents planned for `barangay: 0`
    — which are the ones carrying #123's two spellings of one purok — land in
    the barangay whose dashboard the barangay-employee spec then reads. With no
    posting to honour the roster's own order stands.
  */
  const ordered =
    registrarBarangayId === null
      ? rest
      : [
          ...rest.filter((barangay) => barangay.id === registrarBarangayId),
          ...rest.filter((barangay) => barangay.id !== registrarBarangayId),
        ];

  return { populated: [ordered[0]!, ordered[1]!], empty: vacant.barangay };
}

/**
 * How many residents in circulation one barangay holds, asked of §50's own list
 * rather than of the dashboard.
 *
 * The list, because the dashboard's distribution is behind the capability this
 * fixture has not switched on yet — and because the list is where the spec's
 * own comparison lands, so "empty" here means empty in the same terms.
 * `limit=1`: the answer wanted is `total`, not a page.
 */
async function barangayPopulation(
  admin: BrowserContext,
  scopeKey: string,
  barangayId: string,
): Promise<number> {
  const { total } = await readJson<{ total: number }>(
    admin,
    `/api/residents?barangayId=${barangayId}&limit=1`,
    scopeKey,
  );

  return total;
}

/** §40's pair as this tenant resolves it, which the ages are chosen against. */
async function classificationThresholds(
  admin: BrowserContext,
  scopeKey: string,
): Promise<{ minorMaxAge: number; seniorMinAge: number }> {
  const resolved = await readJson<{
    minorMaxAge: { value: number };
    seniorMinAge: { value: number };
  }>(admin, "/api/settings/thresholds", scopeKey);

  return {
    minorMaxAge: resolved.minorMaxAge.value,
    seniorMinAge: resolved.seniorMinAge.value,
  };
}

/**
 * The registrar's mirror row: who to move, what role to carry while moving
 * them, and the barangay to put them back in afterwards.
 */
type Posting = {
  /** The `users` row's id, which §56.1's assignment is addressed to. */
  readonly id: string;
  /** The role the row already holds, sent unchanged — see `assign`. */
  readonly role: string;
  /** Where this account was found, and where it is left (§22.1). */
  readonly original: string | null;
};

async function postingFor(
  admin: BrowserContext,
  scopeKey: string,
  actor: string,
): Promise<Posting> {
  const clerkUserId = await actorUserId(actor);
  const { users } = await readJson<{
    users: { id: string; clerkUserId: string; role: string; barangayId: string | null }[];
  }>(admin, "/api/users?limit=100", scopeKey);
  const mirrored = users.find((user) => user.clerkUserId === clerkUserId);

  if (mirrored === undefined) {
    throw new Error(
      `${actor} (${clerkUserId}) has no mirror row in the enabled municipality, so ` +
        "they cannot register: a tenant request whose actor has no `users` row is " +
        "refused as NOT_MIRRORED. `pnpm db:mirror:reconcile --all` is the repair " +
        "(docs/runbooks/e2e.md).",
    );
  }

  if (mirrored.barangayId === null) {
    /*
      The prerequisite the fixture cannot supply and must not paper over
      (§22.1, §56.1). The posting is *restored* when this hook finishes, so an
      account that arrived unscoped is put back unscoped — and a spec that then
      reads a page as this actor sees `mayReadDashboard` answer false and the
      failure state rather than the surface, which is a thirty-second locator
      timeout reading as an application bug (ticket 122).

      Stated here, beside the mirror-row check it mirrors, because both are the
      same class of gap: the run is configured against an account the runbook
      describes and this one does not match it.
    */
    throw new Error(
      `${actor} (${clerkUserId}) has a mirror row carrying no barangay, so their ` +
        "scope reaches no rows: §22.1's scope is MICS's rather than Clerk's, and " +
        "neither the CLI nor the membership webhook can supply it. Assign one at " +
        "/settings/users, or with the `update users set barangay_id = …` " +
        "one-liner in docs/runbooks/e2e.md.",
    );
  }

  return { id: mirrored.id, role: mirrored.role, original: mirrored.barangayId };
}

/**
 * Posts the registrar to one barangay, through §56.1's assignment.
 *
 * The role sent is the role the mirror already holds, so `assignUserScope`
 * writes nothing to Clerk — it calls the instance only when the role itself
 * changes, and the development instance is shared by every worktree.
 *
 * A `409` is a success this treats as one: the module refuses an assignment
 * that would change neither the role nor the barangay, which is exactly the
 * state the restoring call finds when the account started where it ended.
 */
async function assign(
  admin: BrowserContext,
  posting: Posting,
  barangayId: string | null,
): Promise<void> {
  const response = await admin.request.patch(`/api/users/${posting.id}`, {
    data: { role: posting.role, barangayId },
  });

  if (!response.ok() && response.status() !== 409) {
    throw new Error(
      `Posting the registrar to barangay ${barangayId} failed: ` +
        `${response.status()} ${await response.text()}`,
    );
  }
}

/** §39's minimum: the fields `registerResidentInput` requires and no more. */
type RegistrationDetails = {
  readonly firstName: string;
  readonly lastName: string;
  readonly dateOfBirth: string;
  /** §39's optional purok, omitted for the residents that are to have none. */
  readonly purokSitio?: string;
};

/**
 * Registers one resident as the signed-in barangay actor, and answers with its
 * id.
 *
 * `201` and nothing else. A `200` is §42's list of candidates rather than a
 * record (`ResidentRegistrationPayload`), and reading an id out of one would be
 * a fixture quietly registering fewer residents than it thinks — which is the
 * class of failure this whole file exists to remove. `duplicate_detection` is
 * off while this runs, so a `200` here means the capability was switched on by
 * something else concurrently and the run should say so rather than continue.
 */
async function register(
  tenant: BrowserContext,
  details: RegistrationDetails,
): Promise<string> {
  const response = await tenant.request.post("/api/residents", {
    data: { ...details, sex: "FEMALE", civilStatus: "SINGLE" },
  });

  if (response.status() !== 201) {
    throw new Error(
      `Registering ${details.firstName} ${details.lastName} answered ` +
        `${response.status()} rather than 201: ${await response.text()}`,
    );
  }

  return ((await response.json()) as { data: { resident: { id: string } } }).data.resident
    .id;
}

/**
 * One correction, so §48's "recently updated" counts an actual edit rather than
 * only the registrations.
 *
 * The two windows overlap by design — a record registered and corrected inside
 * the window is in both figures — and this is what makes the overlap something
 * a reader can see rather than something the widget's docstring asserts.
 */
async function edit(admin: BrowserContext, id: string): Promise<void> {
  const response = await admin.request.patch(`/api/residents/${id}`, {
    data: { middleName: "Corrected" },
  });

  /*
    The outcome and not only the status, for `register`'s reason read at the
    other end. Since #94 an edit has the registration's two endings and both
    are `200`: a `DUPLICATES_FOUND` answer has written **nothing**
    (`ResidentUpdatePayload`). `duplicate_detection` is off while this runs, but
    it is off for a *shared* municipality that `duplicate-dialog.spec.ts`
    switches on for itself — and `fullyParallel` means that can happen during
    this hook. A correction that silently did not happen would leave the claim
    about #48's overlap true only by accident.
  */
  const outcome = response.ok()
    ? ((await response.json()) as { data: { outcome: string } }).data.outcome
    : null;

  if (outcome !== "UPDATED") {
    throw new Error(
      `Correcting ${id} answered ${response.status()} ${outcome ?? ""} rather than ` +
        `an UPDATED record: ${await response.text().catch(() => "")}`,
    );
  }
}

/** §47's withdrawal, which is what #121's figure counts. */
async function archive(admin: BrowserContext, id: string): Promise<void> {
  const response = await admin.request.post(`/api/residents/${id}/archive`, {
    data: { reason: "Registered by the browser suite's dashboard fixture." },
  });

  if (!response.ok()) {
    throw new Error(
      `Archiving ${id} failed: ${response.status()} ${await response.text()}`,
    );
  }
}

/**
 * Takes the fixture's records back out, by the ids this run minted.
 *
 * Below the API deliberately, and the only thing in this file that is: §47's
 * archive is a soft delete and the registry offers no removal at all, so there
 * is no handler to ask. A `DELETE` by id is the narrowest thing that can be
 * written instead — it names the rows this run created and can reach no other,
 * and `duplicate_candidates` cascades with them.
 *
 * §46's entries about them are **not** removed. The trail is append-only
 * (§46, `tests/integration/audit-append-only.test.ts`), the events really
 * happened, and a fixture that rewrote history to tidy up after itself would be
 * a worse thing than a few rows of it.
 *
 * The barangay assignments the fixture made are left in place too: every other
 * spec driving those accounts needs a `barangay_id` on their mirror row, so
 * clearing it would break them, and re-running this file simply finds the
 * assignment it wanted already there.
 *
 * Never throws. This runs in `afterAll`, and a teardown that failed would
 * replace a green run's result with an error about cleaning up.
 */
export async function removeRegistryFixture(
  /* Only the ids, so a seeding that failed part way can hand over what it wrote
     without having a whole fixture to describe. */
  fixture: Pick<RegistryFixture, "residentIds">,
  env: Partial<Record<string, string>> = process.env,
): Promise<void> {
  const connectionString = env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL;

  if (!connectionString || fixture.residentIds.length === 0) {
    return;
  }

  const pool = new Pool({ connectionString });

  try {
    await pool.query("delete from residents where id = any($1::uuid[])", [
      fixture.residentIds,
    ]);
  } catch (thrown) {
    console.warn(
      `The dashboard fixture's ${fixture.residentIds.length} resident(s) could not ` +
        `be removed: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
  } finally {
    await pool.end();
  }
}
