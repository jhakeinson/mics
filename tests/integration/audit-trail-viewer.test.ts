import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  municipalityDomains,
  residents,
  systemSettings,
} from "@/db/schema";
import { normalizePhone, normalizeResidentName } from "@/modules/residents/normalization";

/**
 * Ticket 106 (PRD §46, §22.1, §61, §79, §82; CODING_STANDARDS 4.7, 7.2): the
 * municipality's audit viewer — the whole trail, newest first, a page at a
 * time, with the window in the URL and the paging in the database.
 *
 * Everything here runs over the real route, because every criterion this file
 * is for is a property of what the *endpoint* answers rather than of what a
 * screen draws: the row set, the count behind it, the subject each entry
 * names, the link each reader is offered, and the two refusals. The screen's
 * half — that the window reaches the query at all rather than being applied to
 * a fetched-everything list — is `tests/unit/audit-viewer-page.test.tsx`,
 * where the fetch is a spy.
 *
 * Clerk is the one thing faked, the shape
 * `tests/integration/audit-actor-identity.test.ts` uses, because there is no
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
const { GET } = await import("@/app/api/audit-logs/route");
const { permissionsForRole } = await import("@/lib/authorization/role-matrix");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents/capability");
const { mirrorMembership } = await import("../helpers/mirror");

type AuditEntryBody = {
  id: string;
  action: string;
  entityType: string;
  subject: { kind: string; name: string | null; href: string | null };
};

type TrailBody = {
  data?: { entries: AuditEntryBody[]; total: number; limit: number; offset: number };
  error?: { code: string };
};

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

const AUDIT_PATH = "/api/audit-logs";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const ENVIRONMENT = "test";

/**
 * §29's override row, which is how §33's capability is switched on for a
 * tenant. The seed writes every declared key off (CODING_STANDARDS 5.2), so a
 * municipality with a registry is a state a case has to ask for — and a
 * municipality without one is the state a case gets for free.
 */
async function capability(municipalityId: string, enabled: boolean): Promise<void> {
  await db
    .insert(featureFlags)
    .values({ key: RESIDENT_REGISTRY_FLAG, municipalityId, environment: ENVIRONMENT, enabled })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });

  // *After* the write has landed, and that order is the whole of it: the cache
  // is a process-wide read-through, so clearing it first leaves a window in
  // which anything reading a flag repopulates it from the pre-write state and
  // keeps that answer for the rest of the file.
  featureFlagRowCache.clear();
}

const READER_CLERK_ID = "user_2reader";
/** The person the `user.*` entry is *about*, who is never the reader. */
const SUBJECT_CLERK_ID = "user_2subject";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let barangayTwo = "";
let barangayOneName = "";
let readerId = "";
let subjectUserId = "";
let residentId = "";
let domainId = "";
let flagId = "";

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
  options: { host?: string; orgId?: string; clerkUserId?: string } = {},
): Promise<void> {
  beginRequest(options.host ?? SAN_ROQUE_HOST);
  clerk.session = {
    userId: options.clerkUserId ?? READER_CLERK_ID,
    orgId: options.orgId ?? SAN_ROQUE_ORG,
    orgRole: role,
    orgPermissions: [...permissionsForRole(role as never)],
  };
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

/**
 * An entry written through the real writer, so the reads below run against
 * what the application produces rather than against a hand-built row (§46).
 */
function write(event: {
  entityType: string;
  entityId: string | null;
  action: string;
  barangayId?: string | null;
  municipalityId?: string;
  diff?: Parameters<typeof writeAuditLog>[2]["diff"];
}) {
  return writeAuditLog(
    {
      municipalityId: event.municipalityId ?? sanRoqueId,
      actorId: readerId,
      actorRole: MUNICIPAL_ADMIN,
      correlationId: CORRELATION_ID,
    },
    db,
    {
      entityType: event.entityType,
      entityId: event.entityId,
      action: event.action,
      barangayId: event.barangayId ?? null,
      diff: event.diff,
    },
  );
}

const entryFor = (body: TrailBody, action: string) =>
  body.data?.entries.find((entry) => entry.action === action);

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

  [sanRoqueId, exampleCityId] = (await Promise.all(
    DEMO_MUNICIPALITIES.slice(0, 2).map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode));

      return row!.id;
    }),
  )) as [string, string];

  // The seed leaves `clerk_org_id` null; resolving a membership needs one.
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  const seededBarangays = await db
    .select({ id: barangays.id, name: barangays.name })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .orderBy(barangays.name)
    .limit(2);

  barangayOne = seededBarangays[0]!.id;
  barangayOneName = seededBarangays[0]!.name;
  barangayTwo = seededBarangays[1]!.id;

  readerId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: READER_CLERK_ID,
    role: MUNICIPAL_ADMIN,
  });
  subjectUserId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: SUBJECT_CLERK_ID,
    role: BARANGAY_ADMIN,
    barangayId: barangayOne,
  });

  const name = { firstName: "Ana", middleName: null, lastName: "Dela Cruz", suffix: null };
  const [resident] = await db
    .insert(residents)
    .values({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      residentCode: "R-0001",
      ...name,
      dateOfBirth: "1990-01-15",
      sex: "FEMALE",
      civilStatus: "SINGLE",
      normalizedName: normalizeResidentName(name),
      normalizedPhone: normalizePhone(null),
    })
    // `.returning()` without a projection: the exported `db` is a union of the
    // two drivers and the narrowing overload is not available on it.
    .returning();

  residentId = resident!.id;

  const [domain] = await db
    .select({ id: municipalityDomains.id })
    .from(municipalityDomains)
    .where(eq(municipalityDomains.municipalityId, sanRoqueId))
    .limit(1);

  domainId = domain!.id;

  const [flag] = await db
    .insert(featureFlags)
    .values({
      key: "duplicate_detection",
      municipalityId: sanRoqueId,
      // §28's row key. Which environment is immaterial here — nothing
      // evaluates this flag, and the subject lookup finds the row by its id.
      environment: "test",
      enabled: true,
    })
    .returning();

  flagId = flag!.id;

  // §33's registry, on for San Roque: the state a municipality using the
  // application is in, and the one the resident links below are read against.
  await capability(sanRoqueId, true);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
});

afterAll(async () => {
  await closeClient(db);
});

describe("the window", () => {
  beforeEach(async () => {
    // Five entries, written one at a time so `created_at` orders them.
    for (let index = 0; index < 5; index += 1) {
      await write({
        entityType: "municipality_domain",
        entityId: domainId,
        action: "municipality_domain.assigned",
      });
    }
  });

  it("is applied in the database, so two pages hold different rows", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const first = await readTrail("&limit=2&offset=0");
    const second = await readTrail("&limit=2&offset=2");

    expect(first.body.data?.entries).toHaveLength(2);
    expect(second.body.data?.entries).toHaveLength(2);

    const firstIds = first.body.data!.entries.map((entry) => entry.id);
    const secondIds = second.body.data!.entries.map((entry) => entry.id);

    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false);
    // How much trail there is, not how much this page holds — which is what
    // the pager needs and what a page cannot tell from its own rows.
    expect(first.body.data?.total).toBe(5);
    expect(second.body.data?.total).toBe(5);
  });

  it("comes back the same on a reload, because it is the address", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const once = await readTrail("&limit=2&offset=2");
    const again = await readTrail("&limit=2&offset=2");

    expect(again.body.data?.entries.map((entry) => entry.id)).toEqual(
      once.body.data!.entries.map((entry) => entry.id),
    );
  });

  it("is echoed back as the query used it, not as the request asked", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // Above §82's ceiling: the contract falls back to the default rather than
    // clamping, and the answer says which window it served.
    const trail = await readTrail("&limit=5000&offset=1");

    expect(trail.body.data?.limit).toBe(20);
    expect(trail.body.data?.offset).toBe(1);
  });

  it("answers the newest first", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const all = await readTrail("&limit=5");
    const ids = all.body.data!.entries.map((entry) => entry.id);

    // UUID v7 orders by mint time (ADR-0003), which is also the tiebreak the
    // query uses, so newest-first is descending by id here.
    expect(ids).toEqual([...ids].sort().reverse());
  });
});

describe("an entry whose subject is not a resident", () => {
  it("names its own subject, from the tenant's own row", async () => {
    await Promise.all([
      write({ entityType: "barangay", entityId: barangayOne, action: "barangay.updated" }),
      write({ entityType: "user", entityId: subjectUserId, action: "user.assigned" }),
      write({
        entityType: "municipality_domain",
        entityId: domainId,
        action: "municipality_domain.assigned",
      }),
      write({ entityType: "feature_flag", entityId: flagId, action: "feature_flag.enabled" }),
      write({
        entityType: "classification_thresholds",
        entityId: null,
        action: "classification_thresholds.updated",
      }),
      write({ entityType: "user_invitation", entityId: null, action: "user.invited" }),
    ]);

    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&limit=50");

    expect(entryFor(trail.body, "barangay.updated")?.subject).toMatchObject({
      kind: "Barangay",
      name: barangayOneName,
    });
    expect(entryFor(trail.body, "user.assigned")?.subject).toMatchObject({
      kind: "Staff account",
      // The Clerk id, which is the whole of what §16.2's mirror knows.
      name: SUBJECT_CLERK_ID,
    });
    expect(entryFor(trail.body, "municipality_domain.assigned")?.subject.name).toBe(
      "sanroque.localhost",
    );
    expect(entryFor(trail.body, "feature_flag.enabled")?.subject.name).toBe(
      "duplicate_detection",
    );
    // Singular per municipality: the kind is the whole of the subject, and
    // §46's reader is never shown the stored `entity_type`.
    expect(entryFor(trail.body, "classification_thresholds.updated")?.subject).toEqual({
      kind: "Resident classification thresholds",
      name: null,
      href: "/settings/thresholds",
    });
    // An invitation has no MICS row at all, so nothing to name and nowhere to go.
    expect(entryFor(trail.body, "user.invited")?.subject).toEqual({
      kind: "Invitation",
      name: null,
      href: null,
    });
  });

  it("names nothing when the row it points at is gone", async () => {
    await write({ entityType: "barangay", entityId: barangayTwo, action: "barangay.updated" });
    await db.delete(barangays).where(eq(barangays.id, barangayTwo));

    await signIn(MUNICIPAL_ADMIN);

    const entry = entryFor(await readTrail().then((trail) => trail.body), "barangay.updated");

    // The entry survives its subject — the trail is append-only (4.6) — and
    // says what it was about without claiming to still be able to find it.
    expect(entry?.subject).toEqual({ kind: "Barangay", name: null, href: null });
  });
});

describe("the link an entry offers", () => {
  beforeEach(async () => {
    await Promise.all([
      write({
        entityType: "resident",
        entityId: residentId,
        action: "resident.created",
        barangayId: barangayOne,
      }),
      write({ entityType: "user", entityId: subjectUserId, action: "user.assigned" }),
    ]);
  });

  it("takes a municipal administrator to the record it concerns", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const body = (await readTrail("&limit=50")).body;

    expect(entryFor(body, "resident.created")?.subject).toEqual({
      kind: "Resident",
      name: "Ana Dela Cruz",
      href: `/residents/${residentId}`,
    });
    expect(entryFor(body, "user.assigned")?.subject.href).toBe("/settings/users");
  });

  it("offers no resident link where the municipality has no registry", async () => {
    // §33's gate, asked separately from §21.3's grant (CODING_STANDARDS 1.5).
    // A municipality without `resident_registry` has no `/residents/[id]` for
    // anybody, and the trail still holds what was written while it did — so
    // the entry names its subject and offers nowhere to go.
    await capability(sanRoqueId, false);
    await signIn(MUNICIPAL_ADMIN);

    const subject = entryFor((await readTrail("&limit=50")).body, "resident.created")!.subject;

    expect(subject.name).toBe("Ana Dela Cruz");
    expect(subject.href).toBeNull();
    // The ungated surfaces are unaffected: a flag withholds nothing beyond its
    // own capability (ADR-0013).
    expect(entryFor((await readTrail("&limit=50")).body, "user.assigned")?.subject.href).toBe(
      "/settings/users",
    );
  });

  it("offers a municipal employee the resident and not the staff list", async () => {
    // §21.3's own split: `org:resident:read` without `org:user:read`. The
    // viewer does not manufacture a URL it has not established the reader can
    // follow — and `/settings/users` refuses them either way (§63).
    await signIn(MUNICIPAL_EMPLOYEE);

    const body = (await readTrail("&limit=50")).body;

    expect(entryFor(body, "resident.created")?.subject.href).toBe(`/residents/${residentId}`);
    expect(entryFor(body, "user.assigned")?.subject.href).toBeNull();
    // Still told what the entry was about. The surface is what they may not
    // reach, not the fact.
    expect(entryFor(body, "user.assigned")?.subject.name).toBe(SUBJECT_CLERK_ID);
  });
});

describe("a barangay administrator's viewer", () => {
  beforeEach(async () => {
    await Promise.all([
      write({
        entityType: "resident",
        entityId: residentId,
        action: "resident.created",
        barangayId: barangayOne,
      }),
      write({ entityType: "barangay", entityId: barangayTwo, action: "barangay.updated", barangayId: barangayTwo }),
      // The municipality's own event, belonging to no barangay.
      write({
        entityType: "classification_thresholds",
        entityId: null,
        action: "classification_thresholds.updated",
      }),
    ]);
  });

  it("holds their barangay's entries and no others", async () => {
    await mirrorMembership(db, {
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: READER_CLERK_ID,
      role: BARANGAY_ADMIN,
      barangayId: barangayOne,
    });
    await signIn(BARANGAY_ADMIN);

    const trail = await readTrail("&limit=50");

    expect(trail.status).toBe(200);
    expect(trail.body.data?.entries.map((entry) => entry.action)).toEqual([
      "resident.created",
    ]);
    // The count is over the same predicate the page used, so it does not tell
    // them how much of the municipality's trail they are not being shown.
    expect(trail.body.data?.total).toBe(1);
  });

  it("sees the whole municipality's when the reader is municipality-wide", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&limit=50");

    expect(trail.body.data?.total).toBe(3);
  });
});

describe("another municipality's entries", () => {
  it("are absent rather than refused", async () => {
    await write({
      entityType: "barangay",
      entityId: barangayOne,
      action: "barangay.updated",
      municipalityId: exampleCityId,
    });
    await write({ entityType: "user", entityId: subjectUserId, action: "user.assigned" });

    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("&limit=50");

    // A 200 holding this tenant's own rows, which is the same answer a trail
    // with nothing else in it gives: the predicate is part of the query, so
    // the other municipality's row never reaches a check that refuses it
    // (§15, §79, CODING_STANDARDS 7.2).
    expect(trail.status).toBe(200);
    expect(trail.body.data?.entries.map((entry) => entry.action)).toEqual(["user.assigned"]);
    expect(trail.body.data?.total).toBe(1);
  });

  it("cannot be named through an id another tenant's row happens to carry", async () => {
    // `audit_logs.entity_id` has no foreign key, so a row naming another
    // municipality's barangay is one the database would store. The resolution
    // is inside the tenant predicate precisely so it yields no name.
    const [otherBarangay] = await db
      .select({ id: barangays.id, name: barangays.name })
      .from(barangays)
      .where(eq(barangays.municipalityId, exampleCityId))
      .limit(1);

    await write({
      entityType: "barangay",
      entityId: otherBarangay!.id,
      action: "barangay.updated",
    });

    await signIn(MUNICIPAL_ADMIN);

    const entry = entryFor((await readTrail()).body, "barangay.updated");

    expect(entry?.subject.name).toBeNull();
    expect(entry?.subject.href).toBeNull();
  });
});

describe("a member who may not read the trail", () => {
  it("is refused by the endpoint, whatever a page rendered", async () => {
    // §21.3 gives a barangay employee no `org:audit:read` at all, and the
    // refusal is the route's rather than the screen's (CODING_STANDARDS 1.6).
    await mirrorMembership(db, {
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: READER_CLERK_ID,
      role: BARANGAY_EMPLOYEE,
      barangayId: barangayOne,
    });
    await signIn(BARANGAY_EMPLOYEE);

    const trail = await readTrail();

    expect(trail.status).toBe(403);
    expect(trail.body.error?.code).toBe("FORBIDDEN");
    expect(trail.body.data).toBeUndefined();
  });
});
