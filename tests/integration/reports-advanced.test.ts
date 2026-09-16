import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  auditLogs,
  barangays,
  duplicateCandidates,
  featureFlags,
  municipalities,
  residentCodeCounters,
  residents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * Ticket #130 end to end (PRD §21.3, §22.1, §33, §39, §41, §42, §44, §47,
 * §48, §50.1, §53, §61, §62, §78, §80, §82, §85): §53's four **advanced**
 * reports, through the real route handlers over real rows.
 *
 * **One suite for all four rather than four**, which is a deliberate departure
 * from the file-per-report shape #127 set. What these four share is not the
 * report — they are four different queries over three different tables — it is
 * the *harness*: the Clerk fake, the scope-key plumbing, the hostnames, the
 * seeded municipalities and, most of all, the capability that gates every one
 * of them. Four copies of two hundred lines of that would be four places for a
 * flag to be left on by accident, which is the one mistake that would make
 * every gating claim below vacuous.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the
 * production ones. Clerk is the one thing faked, at the SDK boundary (§16.1),
 * in `tests/integration/reports-residents-by-barangay.test.ts`'s shape.
 *
 * The claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **All four are unreachable with `advanced_reports` off**, and refused
 *    without `org:report:read` with it on — identically, which is what proves
 *    the flag granted nothing. The capability is switched on the way §36 does
 *    it, per municipality, with no platform write.
 * 2. **The activity reports run over a range the reader supplies**, carried in
 *    the URL, and **a malformed or out-of-range range is refused with a 422**
 *    rather than answering over some other period.
 * 3. **The duplicates report reads the candidates table and writes nothing** —
 *    proved by capturing the statements the request issues, not by inspecting
 *    the code.
 * 4. **Its status is a parameter**, defaulting to the outstanding work, and the
 *    answer says which statuses it used so it cannot be read as disagreeing
 *    with §48's pending-only figure.
 * 5. **Pairs are scoped through the queue's own pair predicate**: a barangay
 *    reader sees only pairs both of whose records are theirs.
 * 6. **The data-quality report's SQL and its pure rule are one rule**, asserted
 *    row for row against `suspectDateOfBirth` and `hasIncompleteAddress` —
 *    which is the half `tests/unit/data-quality-rules.test.ts` cannot reach.
 * 7. **Every report excludes archived, merged and soft-deleted residents**
 *    through the registry's lifecycle predicate.
 * 8. **Each has its own empty state**, distinguishable from a failure, and
 *    another municipality's is unreachable.
 */

const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

const clerk = vi.hoisted(() => ({
  session: {
    userId: null as string | null,
    orgId: undefined as string | undefined,
    orgRole: undefined as string | undefined,
    orgPermissions: undefined as string[] | undefined,
  },
  publicMetadata: {} as Record<string, unknown>,
  memberships: [] as {
    organization: { id: string };
    role: string;
    permissions: string[];
  }[],
}));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
  revalidateTag: () => {},
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
    /** The request scope React's own `cache` memoizes inside. */
    cache: <Args extends unknown[], Result>(fn: (...args: Args) => Result) => {
      const memo = new WeakMap<object, Result>();

      return (...args: Args): Result => {
        if (!memo.has(request.scope)) {
          memo.set(request.scope, fn(...args));
        }

        return memo.get(request.scope)!;
      };
    },
  };
});

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    auth: async () => clerk.session,
    clerkClient: async () => ({
      users: {
        getUser: async (userId: string) => ({
          id: userId,
          publicMetadata: clerk.publicMetadata,
        }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
    }),
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_BARANGAY_COUNT, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { ADVANCED_REPORTS_FLAG } = await import("@/modules/reports/capability");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { residentCalendarToday, calendarDaysBefore } = await import(
  "@/modules/residents/calendar"
);
const { RECENT_ACTIVITY_DAYS } = await import("@/modules/dashboard/recent-activity");
const { MAX_REPORT_WINDOW_DAYS } = await import("@/modules/reports/window");
const { suspectDateOfBirth, suspectDateOfBirthRule } = await import(
  "@/modules/reports/suspect-date-of-birth"
);
const { hasIncompleteAddress } = await import("@/modules/reports/incomplete-address");
const { DEFAULT_REPORT_DUPLICATE_STATUSES, REPORT_DUPLICATE_STATUSES } =
  await import("@/modules/reports/duplicate-status");
/* §48's card is this function, and nothing else — so it is what the report's
   default is compared against, rather than a second number written here. */
const { countPendingDuplicateCandidates } = await import("@/modules/duplicates");
const { resolveRequestContext } = await import("@/modules/auth");
const { requireScope, requireTenant } = await import(
  "@/lib/auth/tenant-request-context"
);
/*
  The scale suite's statement capture, imported rather than re-spelled inline.
  Its own header says a fourth caller is the moment to promote it out of
  `tests/scale/`; #130 is that caller, and promoting it means also collapsing
  the two inline copies under `tests/integration/` — a change to #77's and
  #78's tests that this ticket has no business making. So it is imported where
  it lives, which is still one spelling rather than a third.
*/
const { statementsDuring } = await import("../scale/helpers/query-plan");
const { GET: RECENTLY_REGISTERED } = await import(
  "@/app/api/reports/recently-registered/route"
);
const { GET: RECENTLY_MODIFIED } = await import(
  "@/app/api/reports/recently-modified/route"
);
const { GET: POTENTIAL_DUPLICATES } = await import(
  "@/app/api/reports/potential-duplicates/route"
);
const { GET: DATA_QUALITY } = await import(
  "@/app/api/reports/data-quality-issues/route"
);
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "1d4f8a20-6c31-4e7b-9a52-83bd05c1f7e2";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";

const REPORT_READ = "org:report:read";
const RESIDENT_READ = "org:resident:read";
/**
 * **No `org:duplicate:*` grant anywhere in this suite**, deliberately. §53's
 * reports are all behind `org:report:read` and nothing else, and the
 * potential-duplicates report answering for a reader who could not open §44's
 * queue is the claim, not an oversight — see the section on the status
 * parameter for why that is sound rather than a widening.
 */
const READER_GRANTS = [REPORT_READ, RESIDENT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * The four addresses, keyed by the report key they are under.
 *
 * Walked by the gating suite, so a fifth advanced report added without a
 * gating claim is a row missing from a table rather than a claim nobody
 * noticed was absent.
 */
const ADVANCED = {
  "recently-registered": {
    path: "/api/reports/recently-registered",
    handler: RECENTLY_REGISTERED,
  },
  "recently-modified": {
    path: "/api/reports/recently-modified",
    handler: RECENTLY_MODIFIED,
  },
  "potential-duplicates": {
    path: "/api/reports/potential-duplicates",
    handler: POTENTIAL_DUPLICATES,
  },
  "data-quality-issues": {
    path: "/api/reports/data-quality-issues",
    handler: DATA_QUALITY,
  },
} as const;

type AdvancedReport = keyof typeof ADVANCED;

const ADVANCED_KEYS = Object.keys(ADVANCED) as AdvancedReport[];

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let sanIsidro = "";
let bagongSilang = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type BarangayEntry = { barangayId: string; name: string; total: number };

type QualityEntry = BarangayEntry & {
  incompleteAddress: number;
  suspectDateOfBirth: number;
};

type PairEntry = {
  id: string;
  status: string;
  score: number;
  residentA: { id: string; barangayName: string };
  residentB: { id: string; barangayName: string };
};

type Body<Data> = ErrorBody & { data?: Data };

function beginRequest(
  host: string,
  path: string,
  inbound: Record<string, string> = {},
): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.11",
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signIn(options: {
  host: string;
  organizationId: string;
  clerkUserId?: string;
  role?: string;
  permissions?: string[];
  barangayId?: string | null;
  inbound?: Record<string, string>;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2clerk";

  beginRequest(options.host, "/api/reports", options.inbound);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? BARANGAY_EMPLOYEE,
    orgPermissions: options.permissions ?? READER_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
  });
}

const asBarangayOneEmployee = (
  permissions: string[] = READER_GRANTS,
  inbound: Record<string, string> = {},
) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
    inbound,
  });

const asPoblacionEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2poblacion",
    barangayId: poblacion,
  });

const asMunicipalEmployee = (
  permissions: string[] = READER_GRANTS,
  inbound: Record<string, string> = {},
) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions,
    inbound,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    role: MUNICIPAL_EMPLOYEE,
  });

/** The URL a request arrives at, carrying ADR-0004's scope key. */
async function urlFor(path: string, search = ""): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}${search}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const read = async (report: AdvancedReport, search = "") =>
  ADVANCED[report].handler(new Request(await urlFor(ADVANCED[report].path, search)));

async function answer<Data>(report: AdvancedReport, search = ""): Promise<Data> {
  const response = await read(report, search);
  const body = (await response.json()) as Body<Data>;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!;
}

const activity = (report: AdvancedReport, search = "") =>
  answer<{ entries: BarangayEntry[]; window: { from: string; to: string } }>(
    report,
    search,
  );

const duplicates = (search = "") =>
  answer<{
    candidates: PairEntry[];
    statuses: string[];
    total: number;
    limit: number;
    offset: number;
  }>("potential-duplicates", search);

const quality = (search = "") =>
  answer<{
    entries: QualityEntry[];
    rule: { latestPlausible: string; earliestPlausible: string };
  }>("data-quality-issues", search);

/** §29's override row, which is how a capability is switched on for a tenant. */
function capability(municipalityId: string, key: FeatureFlagKey, enabled: boolean) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({ key, municipalityId, environment: ENVIRONMENT, enabled })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });
}

/** Both municipalities get the capability, because every report here is behind
 * it and the suite's own subject is what the reports answer rather than
 * whether the gate works — which has its own section. */
async function enableAdvanced(): Promise<void> {
  await Promise.all([
    capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true),
    capability(exampleCityId, ADVANCED_REPORTS_FLAG, true),
  ]);
  featureFlagRowCache.clear();
}

type Fixture = {
  code: string;
  firstName: string;
  lastName: string;
  barangayId: string;
  municipalityId: string;
  dateOfBirth?: string;
  purokSitio?: string | null;
  houseNumber?: string | null;
  street?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  status?: "ACTIVE" | "ARCHIVED" | "MERGED";
  mergedIntoId?: string;
  deleted?: boolean;
};

/**
 * The register these reports are taken over.
 *
 * `createdAt` and `updatedAt` are written explicitly rather than defaulted,
 * because a window is the subject: a fixture whose timestamps were "now" could
 * only ever prove that today is inside every window. The addresses and the
 * dates of birth are chosen to sit on the two data-quality rules' boundaries
 * on *either* side, so a rule that was inverted or off by a day fails here.
 */
async function writeResidents(fixtures: readonly Fixture[]): Promise<void> {
  await db.insert(residents).values(
    fixtures.map((fixture) => ({
      municipalityId: fixture.municipalityId,
      barangayId: fixture.barangayId,
      residentCode: fixture.code,
      firstName: fixture.firstName,
      lastName: fixture.lastName,
      middleName: null,
      dateOfBirth: fixture.dateOfBirth ?? "1990-06-14",
      sex: "FEMALE" as const,
      civilStatus: "SINGLE" as const,
      /*
        `=== undefined` and **not** `??`, which is the bug this comment is
        here to stop somebody reintroducing: every one of these columns is
        nullable and a fixture's whole point is often to set one to `null`, so
        `fixture.purokSitio ?? "Purok 3"` quietly puts the default back and the
        record that was meant to have no address has one. The suite passed with
        it — including the claim that the SQL and the pure rule agree, since
        both were reading the same wrong rows.
      */
      purokSitio: fixture.purokSitio === undefined ? "Purok 3" : fixture.purokSitio,
      houseNumber:
        fixture.houseNumber === undefined ? "12" : fixture.houseNumber,
      street: fixture.street === undefined ? "Rizal Street" : fixture.street,
      normalizedName: normalizeResidentName({
        firstName: fixture.firstName,
        middleName: null,
        lastName: fixture.lastName,
        suffix: null,
      }),
      normalizedPhone: null,
      status: fixture.status ?? ("ACTIVE" as const),
      mergedIntoId: fixture.mergedIntoId ?? null,
      deletedAt: fixture.deleted === true ? new Date() : null,
      ...(fixture.createdAt === undefined ? {} : { createdAt: fixture.createdAt }),
      ...(fixture.updatedAt === undefined ? {} : { updatedAt: fixture.updatedAt }),
    })),
  );
}

async function residentIdWithCode(
  municipalityId: string,
  code: string,
): Promise<string> {
  const [row] = await db
    .select({ id: residents.id })
    .from(residents)
    .where(
      and(
        eq(residents.municipalityId, municipalityId),
        eq(residents.residentCode, code),
      ),
    );

  return row!.id;
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, municipalityId), eq(barangays.name, name)));

  return row!.id;
}

/**
 * Noon on a calendar day, where the resident is (§78).
 *
 * Midday rather than midnight on purpose: a fixture written at `00:00+08:00`
 * sits exactly on `residentDayRange`'s lower bound, so an off-by-one in either
 * direction would still include it and the boundary claims would pass
 * vacuously. Noon is unambiguously inside its own day and outside both
 * neighbours.
 */
function noonOn(day: string): Date {
  return new Date(`${day}T12:00:00.000+08:00`);
}

/** Today on the registry's calendar, read once — the same day the reports
 * resolve their default window and their date rule against. */
let today = "";

/** The three days the activity claims are made about. */
let insideWindow = "";
let beforeWindow = "";
let longAgo = "";

async function writePopulation(): Promise<void> {
  await writeResidents([
    // Barangay 1: two registered inside §48's default window, one long before
    // it but *modified* inside it — which is the pair of facts that separates
    // the two activity reports.
    {
      code: "RES-000001",
      firstName: "Ana",
      lastName: "Villanueva",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
    },
    {
      code: "RES-000002",
      firstName: "Ben",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
      // No address below the barangay at all: the one thing §41's address rule
      // counts.
      purokSitio: null,
      houseNumber: "  ",
      street: "",
    },
    {
      code: "RES-000010",
      firstName: "Karla",
      lastName: "Tan",
      // Bagong Silang and not San Isidro, which the fixture keeps empty so the
      // `LEFT JOIN` phantom-row claim below has a barangay with nobody in it.
      barangayId: bagongSilang,
      municipalityId: sanRoqueId,
      createdAt: noonOn(longAgo),
      updatedAt: noonOn(longAgo),
      /*
        An address of nothing but whitespace the *database's* bare `btrim` would
        not strip: a tab, a newline and a pasted non-breaking space, which is
        what a spreadsheet import leaves behind. `btrim(col)` with no character
        set strips ASCII spaces only, so this row is what separates "the SQL and
        the pure rule are one rule" from "they agree on the easy cases".
      */
      purokSitio: "\t",
      houseNumber: "\u00a0",
      street: "\n ",
    },
    {
      code: "RES-000003",
      firstName: "Cita",
      lastName: "Reyes",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      createdAt: noonOn(longAgo),
      updatedAt: noonOn(insideWindow),
      // 1 January of a plausible year: a placeholder, and the case that proves
      // the rule is about the month *and* the day rather than the year.
      dateOfBirth: "1985-01-01",
    },
    // Poblacion: registered the day before the default window opens, so it is
    // out of both reports until the reader widens the range — which is the
    // whole of what #130 adds to §48.
    {
      code: "RES-000004",
      firstName: "Dino",
      lastName: "Reyes",
      barangayId: poblacion,
      municipalityId: sanRoqueId,
      createdAt: noonOn(beforeWindow),
      updatedAt: noonOn(beforeWindow),
    },
    {
      code: "RES-000005",
      firstName: "Elsa",
      lastName: "Alonzo",
      barangayId: poblacion,
      municipalityId: sanRoqueId,
      createdAt: noonOn(longAgo),
      updatedAt: noonOn(longAgo),
      // Both problems on one record, which is what makes `total` visibly not
      // the sum of the two columns.
      purokSitio: null,
      houseNumber: null,
      street: null,
      dateOfBirth: "1969-12-31",
    },
    // §47's withdrawn records, every one of them inside the window and every
    // one of them carrying both data-quality problems: a report that composed
    // only the tenant predicate, or grew its own status test, counts them.
    {
      code: "RES-000006",
      firstName: "Fidel",
      lastName: "Mendoza",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
      purokSitio: null,
      houseNumber: null,
      street: null,
      dateOfBirth: "1800-01-01",
      status: "ARCHIVED",
      deleted: true,
    },
    {
      code: "RES-000007",
      firstName: "Gina",
      lastName: "Bautista",
      barangayId: poblacion,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
      purokSitio: null,
      houseNumber: null,
      street: null,
      deleted: true,
    },
    {
      code: "RES-000009",
      firstName: "Jun",
      lastName: "Delos Santos",
      barangayId: bagongSilang,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
    },
  ]);

  await writeResidents([
    {
      code: "RES-000008",
      firstName: "Hana",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
      purokSitio: null,
      houseNumber: null,
      street: null,
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
    },
  ]);

  await writeResidents([
    {
      code: "RES-000001",
      firstName: "Iris",
      lastName: "Santos",
      barangayId: exampleCityBarangay,
      municipalityId: exampleCityId,
      createdAt: noonOn(insideWindow),
      updatedAt: noonOn(insideWindow),
      purokSitio: null,
      houseNumber: null,
      street: null,
    },
  ]);
}

/**
 * §44's candidate pairs, written directly rather than by running detection.
 *
 * Deliberate, and it is the same claim the report makes: detection is a write
 * path, so a test that produced its fixtures by invoking it would be unable to
 * tell "the report ran detection" from "the fixture did". These rows are what
 * detection would have filed, and the report is then measured against a table
 * whose contents nothing in the request could have caused.
 */
async function writeCandidates(): Promise<void> {
  const [ana, ben, cita, dino, elsa, hana] = await Promise.all(
    [
      "RES-000001",
      "RES-000002",
      "RES-000003",
      "RES-000004",
      "RES-000005",
      // §44's absorbed record: status `MERGED`, and therefore out of
      // circulation, which is what makes the pair naming it unreachable.
      "RES-000008",
    ].map((code) => residentIdWithCode(sanRoqueId, code)),
  );

  await db.insert(duplicateCandidates).values([
    // Both in Barangay 1: the pair a Barangay 1 reader can see.
    pair(ana!, ben!, "PENDING", 92),
    // Both in Barangay 1 as well, already judged and not yet merged: the other
    // half of this report's default.
    pair(ana!, cita!, "CONFIRMED_DUPLICATE", 88),
    // Barangay 1 and Poblacion: only a municipal reader reaches it, because
    // the scope predicate requires *both* records to be the reader's.
    pair(ben!, dino!, "PENDING", 77),
    // Both in Poblacion, judged the other way: the resolved history, which is
    // out of the default and reachable by asking.
    pair(dino!, elsa!, "NOT_DUPLICATE", 71),
    // A consolidated pair, naming the record a merge absorbed. It is here so
    // the claim that this report cannot show a merged pair is made against a
    // row that exists rather than against an empty table.
    pair(ben!, hana!, "MERGED", 95),
  ]);
}

function pair(
  one: string,
  other: string,
  status: "PENDING" | "CONFIRMED_DUPLICATE" | "NOT_DUPLICATE" | "MERGED",
  score: number,
) {
  // `resident_a_id < resident_b_id` is the table's canonical ordering
  // (`src/modules/duplicates/pair.ts`); written here the same way so a fixture
  // cannot be a row the application could never produce.
  const [residentAId, residentBId] = one < other ? [one, other] : [other, one];

  return {
    municipalityId: sanRoqueId,
    residentAId,
    residentBId,
    score,
    threshold: 70,
    signals: [{ signal: "NAME_SIMILAR" as const, contribution: 40 }],
    status,
    detectedAt: new Date(),
  };
}

const SAN_ROQUE_BARANGAYS = DEMO_BARANGAY_COUNT;

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();

  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = {};
  clerk.memberships = [];

  const [sanRoque, exampleCity] = await Promise.all(
    DEMO_MUNICIPALITIES.map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode));

      return row!.id;
    }),
  );

  sanRoqueId = sanRoque!;
  exampleCityId = exampleCity!;

  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

  [barangayOne, poblacion, sanIsidro, bagongSilang, exampleCityBarangay] =
    await Promise.all([
      barangayIdNamed(sanRoqueId, "Barangay 1"),
      barangayIdNamed(sanRoqueId, "Poblacion"),
      barangayIdNamed(sanRoqueId, "San Isidro"),
      barangayIdNamed(sanRoqueId, "Bagong Silang"),
      barangayIdNamed(exampleCityId, "Barangay 1"),
    ]);

  /*
    The registry's own reading of "which day is it" (§78), and the only one
    this suite takes: the days below and the days the reports resolve are then
    the same calendar, so a fixture written "inside the window" is inside it
    for the same reason the report says so.
  */
  today = residentCalendarToday();
  insideWindow = calendarDaysBefore(today, 1);
  beforeWindow = calendarDaysBefore(today, RECENT_ACTIVITY_DAYS);
  longAgo = calendarDaysBefore(today, 200);

  await writePopulation();
  await writeCandidates();
  await enableAdvanced();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("all four are behind the capability, and the capability grants nothing (§33)", () => {
  it.each(ADVANCED_KEYS)(
    "%s is unreachable with advanced_reports off",
    async (report) => {
      // Genuinely off, per municipality, rather than merely unset: this is the
      // state a tenant the rollout has not reached is in.
      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);
      featureFlagRowCache.clear();

      await asMunicipalEmployee();
      const response = await read(report);
      const body = (await response.json()) as ErrorBody;

      // 404 and not 403: a capability a tenant does not have reads as one that
      // does not exist, and `FEATURE_DISABLED` shares `NOT_FOUND`'s status and
      // its message for exactly that reason (§33, CODING_STANDARDS 7.2,
      // `src/lib/errors/codes.ts`). The code is asserted as well, because it is
      // what distinguishes "the rollout has not reached you" from "no such
      // report" in the log without distinguishing them to the caller.
      expect(response.status).toBe(404);
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    },
  );

  it.each(ADVANCED_KEYS)(
    "%s is reachable once the municipality switches it on, with no platform write",
    async (report) => {
      // `advanced_reports` is `delegable: true`, so a municipal administrator
      // turns it on through §36 and the platform does nothing. The seed writes
      // a platform row per key at the declared default, so "no platform write"
      // is not "no platform row" — it is that the platform's row is untouched
      // and the capability is on anyway.
      const [platformRow] = await db
        .select({ enabled: featureFlags.enabled })
        .from(featureFlags)
        .where(
          and(
            eq(featureFlags.key, ADVANCED_REPORTS_FLAG),
            eq(featureFlags.environment, ENVIRONMENT),
            sql`${featureFlags.municipalityId} is null`,
          ),
        );

      expect(platformRow?.enabled).toBe(false);

      await asMunicipalEmployee();
      expect((await read(report)).status).toBe(200);
    },
  );

  it.each(ADVANCED_KEYS)(
    "%s refuses a reader without org:report:read, with the capability on",
    async (report) => {
      // The actor holds the registry's own read grant — just not the one §53's
      // reports are behind. `FORBIDDEN` and not a 404: they are a member of
      // this municipality and already know it exists.
      await asMunicipalEmployee([RESIDENT_READ]);

      const response = await read(report);
      const body = (await response.json()) as ErrorBody;

      expect(response.status).toBe(403);
      expect(body.error?.code).toBe("FORBIDDEN");
    },
  );

  it.each(ADVANCED_KEYS)(
    "%s denies an actor without the permission identically, on or off",
    async (report) => {
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOn = await read(report);
      const whileOnBody = (await whileOn.json()) as ErrorBody;

      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);
      featureFlagRowCache.clear();
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOff = await read(report);
      const whileOffBody = (await whileOff.json()) as ErrorBody;

      // Permission before flag (CODING_STANDARDS 1.5). If the two differed,
      // the refusal would be a probe for which municipalities have the
      // capability — and the flag would be standing in for a permission.
      expect(whileOn.status).toBe(whileOff.status);
      expect(whileOnBody.error?.code).toBe(whileOffBody.error?.code);
      expect(whileOnBody.error?.code).toBe("FORBIDDEN");
    },
  );

  it.each(ADVANCED_KEYS)(
    "%s refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)",
    async (report) => {
      // A barangay role with no barangay assigned yet (§56.1) has an absent
      // scope. Absent denies — it must not silently report on the whole
      // municipality.
      await signIn({
        host: SAN_ROQUE_HOST,
        organizationId: SAN_ROQUE_ORG,
        clerkUserId: "user_2unscoped",
        barangayId: null,
      });

      expect((await read(report)).status).toBe(403);
    },
  );

  it.each(ADVANCED_KEYS)(
    "%s refuses a member of another municipality on this hostname",
    async (report) => {
      await signIn({
        host: SAN_ROQUE_HOST,
        organizationId: EXAMPLE_CITY_ORG,
        clerkUserId: "user_2crosstenant",
        role: MUNICIPAL_EMPLOYEE,
      });

      const response = await read(report);

      expect(response.status).toBe(404);
      expect(((await response.json()) as ErrorBody).error?.code).toBe("NOT_FOUND");
    },
  );
});

describe("the activity reports run over a range the reader supplies (§50.1, §53)", () => {
  it("opens on §48's thirty days when the address carries no window", async () => {
    await asMunicipalEmployee();
    const report = await activity("recently-registered");

    // The same window §48's widget states, so a reader arriving from the
    // dashboard is looking at the period they were just shown.
    expect(report.window.to).toBe(today);
    expect(report.window.from).toBe(calendarDaysBefore(today, RECENT_ACTIVITY_DAYS - 1));
  });

  it("counts only the registrations inside the default window", async () => {
    await asMunicipalEmployee();
    const byId = new Map(
      (await activity("recently-registered")).entries.map((row) => [
        row.barangayId,
        row.total,
      ]),
    );

    // Barangay 1 registered two inside it; Cita was registered long ago and
    // Poblacion's two are the day before it opens and long ago.
    expect(byId.get(barangayOne)).toBe(2);
    expect(byId.get(poblacion)).toBe(0);
    expect(byId.get(bagongSilang)).toBe(1);
  });

  it("widens to the range the address asks for, and says which one it used", async () => {
    const window = `?from=${beforeWindow}&to=${today}`;

    await asMunicipalEmployee();
    const report = await activity("recently-registered", window);
    const byId = new Map(
      report.entries.map((row) => [row.barangayId, row.total]),
    );

    // Dino was registered the day the reader's window now opens on — the fact
    // the default excluded and the chosen range includes, which is the whole
    // of what a reader-chosen window buys over §48's fixed one.
    expect(report.window).toEqual({ from: beforeWindow, to: today });
    expect(byId.get(poblacion)).toBe(1);
    expect(byId.get(barangayOne)).toBe(2);
  });

  it("includes both ends of the range", async () => {
    // A one-day window on the day Dino was registered: `residentDayRange`'s
    // upper bound is `< the next midnight`, so a record written at noon on the
    // closing day is inside the range a reader asked for.
    await asMunicipalEmployee();
    const report = await activity(
      "recently-registered",
      `?from=${beforeWindow}&to=${beforeWindow}`,
    );

    expect(
      report.entries.reduce((running, row) => running + row.total, 0),
    ).toBe(1);
  });

  it("separates the two reports: modified counts a correction the other misses", async () => {
    // Cita was registered long ago and corrected inside the window. She is in
    // the modified report and not the registered one, which is the pair of
    // facts that makes these two reports rather than one.
    await asMunicipalEmployee();
    const registered = await activity("recently-registered");

    await asMunicipalEmployee();
    const modified = await activity("recently-modified");

    const total = (report: { entries: BarangayEntry[] }, barangayId: string) =>
      report.entries.find((row) => row.barangayId === barangayId)?.total;

    expect(total(registered, barangayOne)).toBe(2);
    expect(total(modified, barangayOne)).toBe(3);
  });

  it("lists every barangay, including the ones with no activity", async () => {
    await asMunicipalEmployee();
    const report = await activity("recently-registered");

    // The row a `GROUP BY residents.barangay_id` drops, and the one a
    // consolidator opens this report for: a unit that filed nothing.
    expect(report.entries).toHaveLength(SAN_ROQUE_BARANGAYS);
    expect(
      report.entries.find((row) => row.barangayId === sanIsidro)?.total,
    ).toBe(0);
  });

  it("excludes archived, merged and soft-deleted residents", async () => {
    // Barangay 1 holds an archived-and-soft-deleted row and a merged one, both
    // registered inside the window; Poblacion holds a soft-deleted `ACTIVE`
    // one. A report composing only the tenant predicate would answer four for
    // Barangay 1 and one for Poblacion.
    await asMunicipalEmployee();
    const byId = new Map(
      (await activity("recently-registered")).entries.map((row) => [
        row.barangayId,
        row.total,
      ]),
    );

    expect(byId.get(barangayOne)).toBe(2);
    expect(byId.get(poblacion)).toBe(0);
  });

  it("renders the same report on a reload of the same address", async () => {
    const address = `?from=${beforeWindow}&to=${today}&sort=name&direction=asc`;

    await asMunicipalEmployee();
    const first = await activity("recently-registered", address);

    await asMunicipalEmployee();
    expect(await activity("recently-registered", address)).toEqual(first);
  });

  it("orders by the address, and still forgives a nonsense ordering", async () => {
    await asMunicipalEmployee();
    const names = (
      await activity("recently-registered", "?sort=name&direction=asc")
    ).entries.map((row) => row.name);

    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

    // The ordering group is `reportQuery`'s, `.catch` and all: a mangled sort
    // re-orders rows that are all on the screen, which is a harmless widening
    // rather than a different question.
    await asMunicipalEmployee();
    const ordinary = await activity("recently-registered");

    await asMunicipalEmployee();
    expect(
      await activity("recently-registered", "?sort=sideways&direction=widdershins"),
    ).toEqual(ordinary);
  });
});

describe("an unusable window is refused, never quietly answered (§85; #130)", () => {
  const REFUSED = [
    ["a malformed day", "?from=2026-13-01&to=2026-03-31"],
    ["a day that does not exist", "?from=2026-02-30&to=2026-03-31"],
    ["only a first day", "?from=2026-01-01"],
    ["only a last day", "?to=2026-01-31"],
    ["a backwards range", "?from=2026-03-31&to=2026-01-01"],
    ["a range wider than the ceiling", "?from=2020-01-01&to=2026-01-01"],
  ] as const;

  it.each(REFUSED)(
    "refuses %s with 422 rather than answering over some other period",
    async (_name, search) => {
      await asMunicipalEmployee();
      const response = await read("recently-registered", search);
      const body = (await response.json()) as ErrorBody;

      expect(response.status).toBe(422);
      expect(body.error?.code).toBe("VALIDATION_FAILED");
      expect(body.error?.correlationId).toBe(CORRELATION_ID);
    },
  );

  it.each(REFUSED)("refuses %s on the modified report too", async (_name, search) => {
    await asMunicipalEmployee();

    expect((await read("recently-modified", search)).status).toBe(422);
  });

  it("answers a window of exactly the ceiling", async () => {
    const to = today;
    const from = calendarDaysBefore(to, MAX_REPORT_WINDOW_DAYS - 1);

    await asMunicipalEmployee();
    expect((await read("recently-registered", `?from=${from}&to=${to}`)).status).toBe(
      200,
    );
  });

  it("refuses before it reads, so an unusable window costs no query", async () => {
    await asMunicipalEmployee();

    const { statements } = await statementsDuring(db, async () => {
      const response = await read("recently-registered", "?from=2026-13-01&to=2026-01-01");

      expect(response.status).toBe(422);
    });

    // Nothing touches `residents`. The refusal is the parse, at the boundary,
    // and not a query whose answer is then discarded.
    expect(statements.some((statement) => /\bresidents\b/i.test(statement.text))).toBe(
      false,
    );
  });

  it("refuses the same window on the endpoint that the page's parse refuses", async () => {
    // The page reads `reportWindowRequest` — the same schema, `safeParse`d —
    // so the two cannot disagree about which windows are acceptable. Pinned
    // over the whole refused set rather than argued in a comment.
    const { reportWindowRequest } = await import("@/modules/reports/window");

    for (const [name, search] of REFUSED) {
      const params = Object.fromEntries(new URLSearchParams(search.slice(1)));

      expect(reportWindowRequest(params).ok, name).toBe(false);
    }
  });
});

describe("a barangay reader's activity report is their own barangay's (§22.1, §61, §80)", () => {
  it("covers one barangay whatever the request says", async () => {
    await asBarangayOneEmployee();
    let report = await activity("recently-registered");

    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]!.barangayId).toBe(barangayOne);
    expect(report.entries[0]!.total).toBe(2);

    // The query contract names no barangay and no municipality, and zod strips
    // what it does not name — so none of these has anywhere to land.
    await asBarangayOneEmployee();
    report = await activity("recently-registered", `?barangayId=${poblacion}`);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]!.barangayId).toBe(barangayOne);

    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    report = await activity(
      "recently-registered",
      `?barangayId=${poblacion}&municipalityId=${exampleCityId}`,
    );
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]!.barangayId).toBe(barangayOne);
  });

  it("reports on the hostname's tenant and never on the other", async () => {
    await asMunicipalEmployee();
    const sanRoque = await activity("recently-registered");

    await asExampleCityEmployee();
    const exampleCity = await activity("recently-registered");

    // Both tenants carry the same four barangay names, which is the seed's
    // whole point (§60), so the ids are what distinguishes the answers.
    const sanRoqueIds = new Set(sanRoque.entries.map((row) => row.barangayId));

    expect(exampleCity.entries.every((row) => !sanRoqueIds.has(row.barangayId))).toBe(
      true,
    );
  });
});

describe("the potential-duplicates report reads the table and runs no detection", () => {
  it("writes nothing at all when it is viewed", async () => {
    const before = await db
      .select({ total: sql<number>`count(*)` })
      .from(duplicateCandidates);

    await asMunicipalEmployee();

    const { statements } = await statementsDuring(db, async () => {
      expect((await read("potential-duplicates")).status).toBe(200);
    });

    const after = await db
      .select({ total: sql<number>`count(*)` })
      .from(duplicateCandidates);

    // Two claims, and the second is the one worth having. The row count is
    // unchanged — but a count alone would also pass for a read that wrote and
    // rolled back, or that updated a row in place. So every statement the
    // request sent is inspected: none of them is a write, and none of them
    // opens a transaction (CODING_STANDARDS 4.3).
    expect(after[0]!.total).toBe(before[0]!.total);
    expect(statements.length).toBeGreaterThan(0);

    for (const statement of statements) {
      expect(
        /^\s*(insert|update|delete|begin|commit|truncate)\b/i.test(statement.text),
        statement.text.slice(0, 120),
      ).toBe(false);
    }
  });

  it("does not run a similarity scan", async () => {
    await asMunicipalEmployee();

    const { statements } = await statementsDuring(db, async () => {
      await read("potential-duplicates");
    });

    // Detection is trigram similarity over `normalized_name`
    // (`findSimilarResidents`). A report that invoked it would cost one of
    // these per row and would file candidates as a side effect of a `GET`.
    expect(
      statements.some((statement) => /similarity\s*\(/i.test(statement.text)),
    ).toBe(false);
  });
});

describe("the candidate status is a report parameter (§44, §48, §53)", () => {
  it("defaults to the outstanding work: pending, plus confirmed and unmerged", async () => {
    await asMunicipalEmployee();
    const report = await duplicates();

    expect([...report.statuses].sort()).toEqual(
      [...DEFAULT_REPORT_DUPLICATE_STATUSES].sort(),
    );
    expect(report.total).toBe(3);
    expect(report.candidates.map((candidate) => candidate.status).sort()).toEqual([
      "CONFIRMED_DUPLICATE",
      "PENDING",
      "PENDING",
    ]);
  });

  it("deliberately differs from §48's pending-only figure, and says so", async () => {
    await asMunicipalEmployee();
    const report = await duplicates();

    await asMunicipalEmployee();
    const resolution = await resolveRequestContext();

    expect(resolution.kind).toBe("RESOLVED");

    const scoped = requireScope(
      requireTenant(
        (resolution as { context: Parameters<typeof requireTenant>[0] }).context,
      ),
    );
    const card = await countPendingDuplicateCandidates(scoped, db);

    // §48's card *is* `countPendingDuplicateCandidates`, so it is what the
    // report is compared against rather than a number written here — a third
    // opinion could agree with neither. The card counts pending pairs alone;
    // this report counts the confirmed-and-unmerged as well, because that is
    // work somebody can be assigned. The two differ, and the report's answer
    // carries the statuses so it cannot be read as a disagreement.
    expect(card).toBe(2);
    expect(report.total).toBe(3);
    expect(report.statuses).toContain("CONFIRMED_DUPLICATE");

    await asMunicipalEmployee();
    expect((await duplicates("?status=PENDING")).total).toBe(card);
  });

  it("answers a reader holding org:report:read and no duplicate grant", async () => {
    // §44's queue is behind `org:duplicate:read` and the `duplicate_detection`
    // capability; this report is behind `org:report:read` and
    // `advanced_reports`. That is the point of a report rather than a leak:
    // the rows are the queue's own minimized columns (§73), and #95's
    // objection to a status parameter was about *two grants* — a report has
    // one, so there is no second authorization for the parameter to escape
    // into.
    await asMunicipalEmployee([REPORT_READ]);

    expect((await read("potential-duplicates")).status).toBe(200);
  });

  it("widens to the resolved history when the address asks", async () => {
    await asMunicipalEmployee();
    const report = await duplicates("?status=NOT_DUPLICATE");

    expect(report.statuses).toEqual(["NOT_DUPLICATE"]);
    expect(report.total).toBe(1);
    expect(report.candidates[0]!.status).toBe("NOT_DUPLICATE");
  });

  it("accepts a repeated parameter as the set it is", async () => {
    await asMunicipalEmployee();
    const report = await duplicates("?status=PENDING&status=NOT_DUPLICATE");

    expect(report.total).toBe(3);
    // Normalised into §44's own order and deduplicated, so two spellings of one
    // request are one predicate and one sentence on the screen.
    expect(report.statuses).toEqual(["PENDING", "NOT_DUPLICATE"]);
  });

  it("normalises a duplicated and out-of-order set", async () => {
    await asMunicipalEmployee();
    const first = await duplicates("?status=NOT_DUPLICATE&status=PENDING&status=PENDING");

    await asMunicipalEmployee();
    const second = await duplicates("?status=PENDING&status=NOT_DUPLICATE");

    expect(first).toEqual(second);
  });

  it("falls back to the default for an unreadable status, rather than to no rows", async () => {
    await asMunicipalEmployee();
    const ordinary = await duplicates();

    await asMunicipalEmployee();
    // Per-field forgiving, which is `reportQuery`'s contract rather than the
    // window's: a dropped status narrows a list whose statuses are printed
    // beside it, so the reader sees what they got. A report showing nothing
    // because a parameter was mistyped would be the empty state lying.
    expect(await duplicates("?status=NONSENSE")).toEqual(ordinary);
  });

  it("carries the queue's own page window (§82)", async () => {
    await asMunicipalEmployee();
    const report = await duplicates("?limit=1");

    expect(report.candidates).toHaveLength(1);
    expect(report.limit).toBe(1);
    expect(report.total).toBe(3);
    // Highest score first, which is the queue's order: a report read to assign
    // work opens on the pair a reviewer would start with.
    expect(report.candidates[0]!.score).toBe(92);
  });
});

describe("duplicate pairs are scoped through the existing pair predicate (§22.1, §44)", () => {
  it("shows a barangay reader only pairs both of whose records are theirs", async () => {
    await asBarangayOneEmployee();
    const report = await duplicates(
      "?status=PENDING&status=CONFIRMED_DUPLICATE&status=NOT_DUPLICATE",
    );

    // Of the four fixtures, two are Barangay 1 on both sides. The third
    // straddles Barangay 1 and Poblacion, and the fourth is Poblacion on both
    // sides. A candidate carries no barangay of its own, so this is the scope
    // written over the pair's two joined residents — reused from the review
    // queue rather than written a third time.
    expect(report.total).toBe(2);

    for (const candidate of report.candidates) {
      expect(candidate.residentA.barangayName).toBe("Barangay 1");
      expect(candidate.residentB.barangayName).toBe("Barangay 1");
    }
  });

  it("shows a reader in the other barangay only their own pair", async () => {
    await asPoblacionEmployee();
    const report = await duplicates("?status=NOT_DUPLICATE");

    expect(report.total).toBe(1);
    expect(report.candidates[0]!.residentA.barangayName).toBe("Poblacion");
  });

  it("shows the municipal reader the pair that straddles two barangays", async () => {
    await asMunicipalEmployee();
    const report = await duplicates("?status=PENDING");

    // The pair only a municipal reader can settle, and the one that proves the
    // barangay reader's set above was narrowed rather than merely small.
    expect(report.total).toBe(2);
    expect(
      report.candidates.some(
        (candidate) =>
          candidate.residentA.barangayName !== candidate.residentB.barangayName,
      ),
    ).toBe(true);
  });

  it("withdraws a pair whose record has left the register (§47)", async () => {
    await asMunicipalEmployee();
    expect((await duplicates("?status=PENDING")).total).toBe(2);

    // Archiving one record of a pending pair takes the pair off the work list:
    // a reviewer asked to judge against a record the registry has withdrawn is
    // being asked for a decision nobody can act on.
    await db
      .update(residents)
      .set({ status: "ARCHIVED", deletedAt: new Date() })
      .where(
        and(
          eq(residents.municipalityId, sanRoqueId),
          eq(residents.residentCode, "RES-000001"),
        ),
      );

    await asMunicipalEmployee();
    expect((await duplicates("?status=PENDING")).total).toBe(1);
  });

  it("is empty, not failed, when nothing is at the stages asked for", async () => {
    // Every `NOT_DUPLICATE` pair is Poblacion's, so a Barangay 1 reader asking
    // for the resolved history reaches none of them — an empty report about a
    // register that has one.
    await asBarangayOneEmployee();
    const response = await read("potential-duplicates", "?status=NOT_DUPLICATE");
    const body = (await response.json()) as Body<{
      candidates: unknown[];
      total: number;
    }>;

    // A 200 carrying no candidates, never a 404 and never an error object.
    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.data!.candidates).toEqual([]);
    expect(body.data!.total).toBe(0);
  });

  it("does not offer a merged stage, because it could never answer one", async () => {
    /*
      The review queue's pair predicate — which this report reuses rather than
      forking — requires both records to be in circulation, and a candidate
      only reaches `MERGED` because one of its records was absorbed. So a
      merged pair is structurally unreachable here, and a stage that always
      answered "nothing is waiting to be assigned" about a municipality that
      had consolidated pairs would be a control that lies. The fixture holds
      such a pair, so this fails if the stage is ever offered again without the
      predicate being dealt with.
    */
    const [merged] = await db
      .select({ total: sql<number>`count(*)` })
      .from(duplicateCandidates)
      .where(
        and(
          eq(duplicateCandidates.municipalityId, sanRoqueId),
          eq(duplicateCandidates.status, "MERGED"),
        ),
      );

    expect(Number(merged!.total)).toBe(1);
    expect([...REPORT_DUPLICATE_STATUSES]).not.toContain("MERGED");

    await asMunicipalEmployee();
    const all = await duplicates(
      REPORT_DUPLICATE_STATUSES.map((status) => `status=${status}`).join("&"),
    );

    expect(all.candidates.every((candidate) => candidate.status !== "MERGED")).toBe(
      true,
    );
  });

  it("keeps the readable stages when one member of the set is not", async () => {
    await asMunicipalEmployee();
    const report = await duplicates("?status=NOT_DUPLICATE&status=MERGRD");

    // The member is dropped and the readable one is kept, which is what makes
    // this contract's forgiveness a *narrowing*. Enumerating the array instead
    // would have failed the whole parse and fallen back to the default, showing
    // the reader two stages they never asked for.
    expect(report.statuses).toEqual(["NOT_DUPLICATE"]);
    expect(report.total).toBe(1);
  });

  it("falls back to the default only when nothing in the set is readable", async () => {
    await asMunicipalEmployee();
    const ordinary = await duplicates();

    await asMunicipalEmployee();
    expect(await duplicates("?status=MERGRD&status=ALSO_NOT")).toEqual(ordinary);
  });
});

describe("the data-quality report flags what its pure rules say it flags (§39, §41)", () => {
  it("counts the incomplete addresses over the nullable columns", async () => {
    await asMunicipalEmployee();
    const byId = new Map(
      (await quality()).entries.map((row) => [row.barangayId, row]),
    );

    // Barangay 1: Ben has a null purok, a whitespace house number and an empty
    // street — nothing locating him below the barangay, which is the rule.
    // Poblacion: Elsa has three nulls. Bagong Silang: Karla has three columns
    // of whitespace the database's bare `btrim` would not have stripped — the
    // row that separates the two halves of the rule agreeing from them merely
    // agreeing on the easy cases. Nobody else, because each of the three
    // columns is optional by intent and a record carrying one of them is
    // located.
    expect(byId.get(barangayOne)!.incompleteAddress).toBe(1);
    expect(byId.get(poblacion)!.incompleteAddress).toBe(1);
    expect(byId.get(bagongSilang)!.incompleteAddress).toBe(1);
    expect(byId.get(sanIsidro)!.incompleteAddress).toBe(0);
  });

  it("counts the suspect dates of birth, and states the rule it used", async () => {
    await asMunicipalEmployee();
    const report = await quality();
    const byId = new Map(report.entries.map((row) => [row.barangayId, row]));

    // Cita is 1 January of a plausible year; Elsa is the epoch-adjacent
    // 1969-12-31, which the 1-January arm does not catch and the exact list
    // does. Everybody else is 1990-06-14.
    expect(byId.get(barangayOne)!.suspectDateOfBirth).toBe(1);
    expect(byId.get(poblacion)!.suspectDateOfBirth).toBe(1);

    // The rule travels, because a count of suspect dates with no rule beside
    // it is a number nobody can act on or reproduce.
    expect(report.rule.latestPlausible).toBe(today);
    expect(report.rule.earliestPlausible < today).toBe(true);
  });

  it("counts a record with both problems once, so the total is not the sum", async () => {
    await asMunicipalEmployee();
    const poblacionRow = (await quality()).entries.find(
      (row) => row.barangayId === poblacion,
    )!;

    // Elsa has an empty address *and* a placeholder birthday. She is one visit,
    // not two — which is the whole reason `total` is its own aggregate rather
    // than an addition the page could do.
    expect(poblacionRow.incompleteAddress).toBe(1);
    expect(poblacionRow.suspectDateOfBirth).toBe(1);
    expect(poblacionRow.total).toBe(1);
  });

  it("agrees with the pure rules row for row, which is what makes them one rule", async () => {
    /*
      The half a unit test cannot reach. `residentsWithSuspectDateOfBirth` and
      `residentsWithIncompleteAddress` are built from the same values the pure
      predicates read, but "built from" is a claim about the code; this is the
      claim about the answer. Every resident in circulation is judged by the
      TypeScript rule and the counts are rebuilt from that judgement, then
      compared against what PostgreSQL said — so an inverted `and`, a
      non-inclusive bound or an `extract` that meant something else fails here
      even though both files still look right.
    */
    await asMunicipalEmployee();
    const report = await quality();
    const rule = suspectDateOfBirthRule(report.rule.latestPlausible);

    const rows = await db
      .select({
        barangayId: residents.barangayId,
        dateOfBirth: residents.dateOfBirth,
        purokSitio: residents.purokSitio,
        houseNumber: residents.houseNumber,
        street: residents.street,
      })
      .from(residents)
      .where(
        and(
          eq(residents.municipalityId, sanRoqueId),
          eq(residents.status, "ACTIVE"),
          sql`${residents.deletedAt} is null`,
        ),
      );

    const expected = new Map<
      string,
      { incompleteAddress: number; suspectDateOfBirth: number; total: number }
    >();

    for (const row of rows) {
      const address = hasIncompleteAddress(row);
      const birth = suspectDateOfBirth(row.dateOfBirth, rule) !== null;
      const running = expected.get(row.barangayId) ?? {
        incompleteAddress: 0,
        suspectDateOfBirth: 0,
        total: 0,
      };

      expected.set(row.barangayId, {
        incompleteAddress: running.incompleteAddress + (address ? 1 : 0),
        suspectDateOfBirth: running.suspectDateOfBirth + (birth ? 1 : 0),
        total: running.total + (address || birth ? 1 : 0),
      });
    }

    for (const entry of report.entries) {
      const mine = expected.get(entry.barangayId) ?? {
        incompleteAddress: 0,
        suspectDateOfBirth: 0,
        total: 0,
      };

      expect(
        {
          incompleteAddress: entry.incompleteAddress,
          suspectDateOfBirth: entry.suspectDateOfBirth,
          total: entry.total,
        },
        entry.name,
      ).toEqual(mine);
    }
  });

  it("excludes archived, merged and soft-deleted records from every column", async () => {
    // Fidel is archived and soft-deleted with an empty address and an 1800
    // birthday; Gina is a soft-deleted `ACTIVE` with an empty address; Hana is
    // merged with an empty address. Every one of them would be counted by a
    // report that composed only the tenant predicate.
    await asMunicipalEmployee();
    const byId = new Map(
      (await quality()).entries.map((row) => [row.barangayId, row]),
    );

    expect(byId.get(barangayOne)!.incompleteAddress).toBe(1);
    expect(byId.get(barangayOne)!.suspectDateOfBirth).toBe(1);
    expect(byId.get(poblacion)!.total).toBe(1);
  });

  it("lists every barangay, including the ones with a clean register", async () => {
    await asMunicipalEmployee();
    const entries = (await quality()).entries;

    expect(entries).toHaveLength(SAN_ROQUE_BARANGAYS);

    // The `LEFT JOIN`'s phantom row satisfies "no purok and no house number and
    // no street" — all three are null on it — so a count written as
    // `count(*) filter (…)` would report one incomplete address in every empty
    // barangay. Counting `residents.id` instead skips the phantom whatever the
    // filter says, and this is the row that proves it: a barangay the fixture
    // gives nobody.
    const empty = entries.find((row) => row.barangayId === sanIsidro)!;

    expect(empty.incompleteAddress).toBe(0);
    expect(empty.suspectDateOfBirth).toBe(0);
    expect(empty.total).toBe(0);
  });

  it("orders by the work, largest first, and by the address when asked", async () => {
    await asMunicipalEmployee();
    const totals = (await quality()).entries.map((row) => row.total);

    expect(totals).toEqual([...totals].sort((a, b) => b - a));

    await asMunicipalEmployee();
    const names = (await quality("?sort=name&direction=asc")).entries.map(
      (row) => row.name,
    );

    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("covers only a barangay reader's own barangay", async () => {
    await asBarangayOneEmployee();
    const entries = (await quality(`?barangayId=${poblacion}`)).entries;

    expect(entries).toHaveLength(1);
    expect(entries[0]!.barangayId).toBe(barangayOne);
  });

  it("is empty, not failed, when the scope holds no barangays", async () => {
    // Residents first: `barangays` is their parent.
    await db.delete(duplicateCandidates).where(
      eq(duplicateCandidates.municipalityId, sanRoqueId),
    );
    await db.delete(residents).where(eq(residents.municipalityId, sanRoqueId));
    await db.delete(barangays).where(eq(barangays.municipalityId, sanRoqueId));

    await asMunicipalEmployee();
    const response = await read("data-quality-issues");
    const body = (await response.json()) as Body<{ entries: unknown[] }>;

    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.data!.entries).toEqual([]);
  });

  it("writes nothing when it is viewed either", async () => {
    await asMunicipalEmployee();

    const { statements } = await statementsDuring(db, async () => {
      expect((await read("data-quality-issues")).status).toBe(200);
    });

    for (const statement of statements) {
      expect(
        /^\s*(insert|update|delete|begin|commit|truncate)\b/i.test(statement.text),
        statement.text.slice(0, 120),
      ).toBe(false);
    }
  });
});
