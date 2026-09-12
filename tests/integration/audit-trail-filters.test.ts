import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  systemSettings,
} from "@/db/schema";

/**
 * Ticket 107 (PRD §46, §22.1, §52, §61, §82, §83; CODING_STANDARDS 1.2, 1.6,
 * 4.7, 6.5, 7.2): the filters that turn §46's chronological wall into an
 * answer — actor, action, entity type, barangay and a range of recorded days.
 *
 * Everything here runs over the real route, because every criterion this file
 * is for is a property of what the *endpoint* answers rather than of what a
 * screen draws: which entries come back, the total behind them, the window
 * over the narrowed set, and the two things a filter must never be able to do
 * — widen a scope, or drop the entries nobody can be named for.
 *
 * **Where each criterion is proved, and why not here.** "Filtering happens in
 * SQL" is checked here by a property no in-memory filter has — the `total`
 * moves with the filter and the window pages the *narrowed* set — and the
 * plans that make it cheap are `tests/scale/audit-filter-scale.test.ts`'s. The
 * address half, that the filters travel between pages at all, is
 * `tests/unit/audit-trail-contract.test.ts` and
 * `tests/unit/audit-viewer-page.test.tsx`, where the fetch is a spy.
 *
 * Clerk is the one thing faked, the shape
 * `tests/integration/audit-trail-viewer.test.ts` uses, because there is no
 * Clerk instance in the test environment.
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
  memberships: [] as { organization: { id: string }; role: string; permissions: string[] }[],
}));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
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
        getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
    }),
  };
});

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { writeAuditLog } = await import("@/modules/audit");
const { auditActorFilterValue } = await import("@/modules/audit/list-contract");
const { GET } = await import("@/app/api/audit-logs/route");
const { permissionsForRole } = await import("@/lib/authorization/role-matrix");
const { mirrorMembership } = await import("../helpers/mirror");

type AuditEntryBody = {
  id: string;
  action: string;
  entityType: string;
  actorRole: string | null;
  barangayId: string | null;
  createdAt: string;
  actor: { kind: string; clerkUserId?: string };
};

type ActorOptionBody =
  | { kind: "USER"; clerkUserId: string; role: string | null }
  | { kind: "ROLE"; role: string };

type TrailBody = {
  data?: {
    entries: AuditEntryBody[];
    total: number;
    limit: number;
    offset: number;
    actors: ActorOptionBody[];
    barangays: { id: string; name: string }[];
  };
  error?: { code: string };
};

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";

const AUDIT_PATH = "/api/audit-logs";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const ADMIN_CLERK_ID = "user_2admin";
const CLERK_CLERK_ID = "user_2clerk";
/** Somebody who acts in a barangay, so a barangay-scoped reader has an actor. */
const BARANGAY_CLERK_ID = "user_2barangay";

let sanRoqueId = "";
let barangayOne = "";
let barangayTwo = "";
let adminId = "";
let clerkUserRowId = "";
let barangayUserId = "";

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });

  request.scope = {};
  request.headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${AUDIT_PATH}`, { headers: raw }),
  );
}

/**
 * The signed-in reader, holding exactly what §21.3 gives their role — read
 * from the matrix rather than listed, so a grant moved there moves what this
 * suite expects rather than leaving a fixture claiming something else.
 */
async function signIn(
  role: string,
  options: { clerkUserId?: string; barangayId?: string } = {},
): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.session = {
    userId: options.clerkUserId ?? ADMIN_CLERK_ID,
    orgId: SAN_ROQUE_ORG,
    orgRole: role,
    orgPermissions: [...permissionsForRole(role as never)],
  };

  if (options.barangayId !== undefined) {
    clerk.publicMetadata = { barangayId: options.barangayId };
  }
}

/** The URL a request arrives at, carrying ADR-0004's scope key. */
async function urlFor(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

async function readTrail(params = ""): Promise<{ status: number; body: TrailBody }> {
  const response = await GET(new Request(`${await urlFor(AUDIT_PATH)}${params}`));

  return { status: response.status, body: (await response.json()) as TrailBody };
}

const actionsOf = (body: TrailBody) => (body.data?.entries ?? []).map((entry) => entry.action);

/**
 * An entry written through the real writer, so the reads below run against
 * what the application produces rather than against a hand-built row (§46).
 */
function write(event: {
  entityType: string;
  entityId: string | null;
  action: string;
  barangayId?: string | null;
  actorId?: string | null;
  actorRole?: string | null;
}) {
  return writeAuditLog(
    {
      municipalityId: sanRoqueId,
      // `undefined` and `null` are different here on purpose: a case that says
      // `actorId: null` is asking for §46's actor-less entry — Phase 3's
      // branding rows — rather than forgetting to name anybody.
      actorId: event.actorId === undefined ? adminId : event.actorId,
      actorRole: event.actorRole === undefined ? MUNICIPAL_ADMIN : event.actorRole,
      correlationId: CORRELATION_ID,
    },
    db,
    {
      entityType: event.entityType,
      entityId: event.entityId,
      action: event.action,
      barangayId: event.barangayId ?? null,
    },
  );
}

/**
 * An entry recorded at a named instant — the only thing this file writes
 * around `writeAuditLog` rather than through it.
 *
 * `created_at` defaults to `now()` and the writer has no parameter for it,
 * deliberately: an audit row records when it was written and nothing should be
 * able to say otherwise (§46, CODING_STANDARDS 4.6). A *date range* filter can
 * only be tested against entries at known instants, so this reaches the column
 * directly. It is still an insert and never an update, so the append-only
 * trigger `0018_audit_logs_append_only.sql` installs is untouched.
 */
function writeAt(at: string, action: string) {
  return db.insert(auditLogs).values({
    municipalityId: sanRoqueId,
    actorId: adminId,
    actorRole: MUNICIPAL_ADMIN,
    entityType: "municipality",
    entityId: null,
    action,
    correlationId: CORRELATION_ID,
    createdAt: new Date(at),
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});

  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags} cascade`,
  );
  await seed(db);

  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode));

  sanRoqueId = row!.id;

  // The seed leaves `clerk_org_id` null; resolving a membership needs one.
  await db
    .update(municipalities)
    .set({ clerkOrgId: SAN_ROQUE_ORG })
    .where(eq(municipalities.id, sanRoqueId));

  const seededBarangays = await db
    .select({ id: barangays.id, name: barangays.name })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .orderBy(barangays.name)
    .limit(2);

  barangayOne = seededBarangays[0]!.id;
  barangayTwo = seededBarangays[1]!.id;

  adminId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: ADMIN_CLERK_ID,
    role: MUNICIPAL_ADMIN,
  });
  clerkUserRowId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: CLERK_CLERK_ID,
    role: MUNICIPAL_EMPLOYEE,
  });
  barangayUserId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: BARANGAY_CLERK_ID,
    role: BARANGAY_ADMIN,
    barangayId: barangayOne,
  });

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
});

afterAll(async () => {
  await closeClient(db);
});

/**
 * Five entries covering every axis a filter narrows by, so a case that names
 * one filter is asserting that the *other four* dimensions were not narrowed
 * with it.
 */
async function writeTheTrail(): Promise<void> {
  await write({
    entityType: "barangay",
    entityId: barangayOne,
    action: "barangay.created",
    barangayId: barangayOne,
  });
  await write({
    entityType: "barangay",
    entityId: barangayTwo,
    action: "barangay.updated",
    barangayId: barangayTwo,
  });
  await write({
    entityType: "municipality",
    entityId: null,
    action: "municipality.updated",
    actorId: clerkUserRowId,
    actorRole: MUNICIPAL_EMPLOYEE,
  });
  await write({
    entityType: "user",
    entityId: null,
    action: "user.assigned",
    actorId: barangayUserId,
    actorRole: BARANGAY_ADMIN,
    barangayId: barangayOne,
  });
  // §46's actor-less entry: Phase 3's branding rows, which carry a role and no
  // user and cannot be backfilled (`AuditActorFilter`).
  await write({
    entityType: "branding",
    entityId: null,
    action: "branding.updated",
    actorId: null,
    actorRole: MUNICIPAL_ADMIN,
  });
}

describe("one filter at a time", () => {
  beforeEach(writeTheTrail);

  it("narrows to one actor's entries, and leaves the rest of the trail out", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(
      `&actor=${encodeURIComponent(
        auditActorFilterValue({ kind: "USER", clerkUserId: CLERK_CLERK_ID }),
      )}`,
    );

    expect(actionsOf(trail.body)).toEqual(["municipality.updated"]);
  });

  it("narrows to one action", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&action=barangay.updated");

    expect(actionsOf(trail.body)).toEqual(["barangay.updated"]);
  });

  it("narrows to one entity type", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&entityType=barangay");

    expect(actionsOf(trail.body).sort()).toEqual(["barangay.created", "barangay.updated"]);
  });

  it("narrows to one barangay, and leaves the municipality's own entries out", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(`&barangayId=${barangayTwo}`);

    // The municipality-level entries carry a null `barangay_id` and belong to
    // no unit, so an equality on the column excludes them — the same reading
    // `actorScoped` takes of a barangay-scoped reader (§22.1).
    expect(actionsOf(trail.body)).toEqual(["barangay.updated"]);
  });
});

describe("the actor filter's actor-less half", () => {
  beforeEach(writeTheTrail);

  it("matches the entries nobody can be named for, by the role they recorded", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(
      `&actor=${encodeURIComponent(
        auditActorFilterValue({ kind: "ROLE", role: MUNICIPAL_ADMIN }),
      )}`,
    );

    // The branding entry, and *only* it: the administrator's own three entries
    // carry the same role and are reachable under their own name, so including
    // them here would make the two kinds overlap rather than partition
    // (`AuditActorFilter`).
    expect(actionsOf(trail.body)).toEqual(["branding.updated"]);
    expect(trail.body.data?.entries[0]?.actor.kind).toBe("ROLE_ONLY");
  });

  it("does not report an actor-less entry as somebody", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(
      `&actor=${encodeURIComponent(
        auditActorFilterValue({ kind: "USER", clerkUserId: ADMIN_CLERK_ID }),
      )}`,
    );

    // The administrator wrote three of the five and the branding entry records
    // their role — but not them — so it is not among the answer.
    expect(actionsOf(trail.body)).not.toContain("branding.updated");
    expect(actionsOf(trail.body).sort()).toEqual([
      "barangay.created",
      "barangay.updated",
    ]);
  });

  it("answers a Clerk id this tenant cannot resolve with no entries, never with all of them", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&actor=user%3Auser_2nobody");

    expect(trail.status).toBe(200);
    expect(trail.body.data?.entries).toEqual([]);
    expect(trail.body.data?.total).toBe(0);
  });
});

describe("filters in combination", () => {
  beforeEach(writeTheTrail);

  it("intersects rather than replacing one another", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(`&entityType=barangay&barangayId=${barangayOne}`);

    expect(actionsOf(trail.body)).toEqual(["barangay.created"]);
  });

  it("renders an empty page for a combination that matches nothing", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // Each half matches something on its own; together they match nothing.
    const trail = await readTrail(`&action=barangay.created&barangayId=${barangayTwo}`);

    // Not a refusal and not a silent reset to everything: an empty page, and a
    // total that agrees with it.
    expect(trail.status).toBe(200);
    expect(trail.body.data?.entries).toEqual([]);
    expect(trail.body.data?.total).toBe(0);
  });
});

describe("the narrowing is the query's", () => {
  beforeEach(writeTheTrail);

  it("counts the narrowed set, not the trail behind it", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const all = await readTrail();
    const narrowed = await readTrail("&entityType=barangay");

    expect(all.body.data?.total).toBe(5);
    // The property no in-memory filter has: a page that fetched everything and
    // discarded rows would still report the trail's own total.
    expect(narrowed.body.data?.total).toBe(2);
  });

  it("pages the narrowed set, so an offset past it is empty rather than the rest of the trail", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&entityType=barangay&limit=2&offset=2");

    expect(trail.body.data?.entries).toEqual([]);
    expect(trail.body.data?.total).toBe(2);
  });

  it("reproduces the same entries in the same order on a reload", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const address = "&entityType=barangay&limit=1&offset=1";
    const once = await readTrail(address);
    const again = await readTrail(address);

    expect(again.body.data?.entries.map((entry) => entry.id)).toEqual(
      once.body.data!.entries.map((entry) => entry.id),
    );
    expect(again.body.data?.limit).toBe(1);
    expect(again.body.data?.offset).toBe(1);
  });
});

describe("a barangay filter is a narrowing, never a widening", () => {
  beforeEach(writeTheTrail);

  it("answers a barangay-scoped reader naming another barangay with no entries", async () => {
    await signIn(BARANGAY_ADMIN, {
      clerkUserId: BARANGAY_CLERK_ID,
      barangayId: barangayOne,
    });

    const own = await readTrail();
    const other = await readTrail(`&barangayId=${barangayTwo}`);

    // Their own barangay's entries are there without a filter …
    expect(actionsOf(own.body).sort()).toEqual(["barangay.created", "user.assigned"]);
    // … and the other unit's are not reachable by naming it. Not a refusal —
    // which would disclose that the other barangay has entries — and not the
    // other barangay's rows (§15, §79, CODING_STANDARDS 7.2).
    expect(other.status).toBe(200);
    expect(other.body.data?.entries).toEqual([]);
    expect(other.body.data?.total).toBe(0);
  });

  it("offers a barangay-scoped reader no barangay options to choose from", async () => {
    await signIn(BARANGAY_ADMIN, {
      clerkUserId: BARANGAY_CLERK_ID,
      barangayId: barangayOne,
    });

    const trail = await readTrail();

    // The screen's half of the same rule: a control whose every value but one
    // answers with nothing is not a control (CODING_STANDARDS 1.6).
    expect(trail.body.data?.barangays).toEqual([]);
  });

  it("offers a municipality-wide reader the tenant's own units and no other's", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail();
    const own = await db
      .select({ id: barangays.id })
      .from(barangays)
      .where(eq(barangays.municipalityId, sanRoqueId));

    expect(trail.body.data!.barangays.length).toBe(own.length);
    expect(trail.body.data!.barangays.every((option) => option.name.length > 0)).toBe(true);
  });
});

/**
 * The bounds, on a column of instants read as Philippine calendar days.
 *
 * The two entries below sit at the first and last second of 12 September 2026
 * **in Manila**, and a third sits one second into the next day. In UTC the
 * first is on the 11th, which is the whole point: a filter that compared the
 * column against a bare date literal, or read the day in the server's zone,
 * would drop it.
 */
describe("a date range includes both of its bounds", () => {
  const DAY = "2026-09-12";
  const FIRST_SECOND = "2026-09-12T00:00:00.000+08:00";
  const LAST_SECOND = "2026-09-12T23:59:59.999+08:00";
  const NEXT_DAY = "2026-09-13T00:00:01.000+08:00";
  const PREVIOUS_DAY = "2026-09-11T23:59:59.000+08:00";

  beforeEach(async () => {
    await writeAt(PREVIOUS_DAY, "municipality.archived");
    await writeAt(FIRST_SECOND, "municipality.created");
    await writeAt(LAST_SECOND, "municipality.activated");
    await writeAt(NEXT_DAY, "municipality.updated");
  });

  it("takes one day as that whole day, from its first instant to its last", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(`&recordedFrom=${DAY}&recordedTo=${DAY}`);

    expect(actionsOf(trail.body).sort()).toEqual([
      "municipality.activated",
      "municipality.created",
    ]);
  });

  it("excludes the day before and the day after", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail(`&recordedFrom=${DAY}&recordedTo=${DAY}`);

    expect(actionsOf(trail.body)).not.toContain("municipality.archived");
    expect(actionsOf(trail.body)).not.toContain("municipality.updated");
  });

  it("takes an open lower end as everything since, and an open upper end as everything until", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const since = await readTrail(`&recordedFrom=${DAY}`);
    const until = await readTrail(`&recordedTo=${DAY}`);

    expect(actionsOf(since.body)).toContain("municipality.updated");
    expect(actionsOf(since.body)).not.toContain("municipality.archived");
    expect(actionsOf(until.body)).toContain("municipality.archived");
    expect(actionsOf(until.body)).not.toContain("municipality.updated");
  });

  it("answers a range written backwards with nothing, rather than swapping it", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&recordedFrom=2026-09-13&recordedTo=2026-09-12");

    expect(trail.status).toBe(200);
    expect(trail.body.data?.total).toBe(0);
  });
});

describe("the actor options a reader is offered", () => {
  beforeEach(writeTheTrail);

  it("are the actors of this reader's own trail, people first", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail();
    const options = trail.body.data!.actors;

    expect(options.filter((option) => option.kind === "USER").map((option) => option.clerkUserId))
      .toEqual([ADMIN_CLERK_ID, BARANGAY_CLERK_ID, CLERK_CLERK_ID]);
    // The actor-less entry's capacity, offered as itself rather than dropped.
    expect(options.filter((option) => option.kind === "ROLE")).toEqual([
      { kind: "ROLE", role: MUNICIPAL_ADMIN },
    ]);
  });

  it("are scoped as the entries are, so a barangay reader is offered only who acted in theirs", async () => {
    await signIn(BARANGAY_ADMIN, {
      clerkUserId: BARANGAY_CLERK_ID,
      barangayId: barangayOne,
    });

    const options = (await readTrail()).body.data!.actors;

    // The municipal employee's entry belongs to no barangay, so neither it nor
    // its actor is in this reader's trail — and the option list cannot be used
    // to learn that somebody exists elsewhere (§22.1, CODING_STANDARDS 7.2).
    expect(options.map((option) => (option.kind === "USER" ? option.clerkUserId : option.role)))
      .toEqual([ADMIN_CLERK_ID, BARANGAY_CLERK_ID]);
  });

  it("can each be used as a filter, and each finds something", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const options = (await readTrail()).body.data!.actors;

    // The agreement between the roster and the filter, asserted rather than
    // argued: every option the screen offers matches at least one entry, which
    // is what "the two are built from the same predicate" buys.
    for (const option of options) {
      const narrowed = await readTrail(
        `&actor=${encodeURIComponent(auditActorFilterValue(option))}`,
      );

      expect(narrowed.body.data?.total).toBeGreaterThan(0);
    }
  });
});

describe("an unreadable filter", () => {
  beforeEach(writeTheTrail);

  it("yields the unfiltered trail rather than an error screen", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // A hand-edited address: an action nobody writes, a malformed actor and a
    // day that does not exist. Every field falls back to absent
    // (CODING_STANDARDS 2.1), which is the trade #77 made for the registry.
    const trail = await readTrail(
      "&action=nonsense&actor=whoever&entityType=ghost&recordedFrom=2026-02-30",
    );

    expect(trail.status).toBe(200);
    expect(trail.body.data?.total).toBe(5);
  });
});
