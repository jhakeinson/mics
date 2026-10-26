import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, barangays, municipalities, systemSettings, users } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import * as environment from "@/lib/env";
import type { AuditActor, RenderedAuditDiff } from "@/modules/audit";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * Ticket #103 (PRD §46, §16.2, §56.2): an audit entry names who acted, and the
 * role they held *at the time*.
 *
 * The two halves are deliberately different kinds of test.
 *
 * The **journey** runs over the real routes: an administrator changes branding,
 * and the entry that change wrote is then read back off `/api/audit-logs`
 * carrying that administrator's mirror identity and the correlation id the
 * mutation's own response carried. Nothing about the actor is asserted from a
 * fixture — the row is the one the application wrote.
 *
 * The **populations** are asserted against the repository, because what is
 * under test there is which rows exist rather than which route serves them: a
 * row with no actor, a row with no actor and no role, a row whose `actor_id`
 * names another municipality's member, and a page of many. `audit_logs` has no
 * foreign key to `users` (see the column's comment), so the last of those is a
 * row the database will store and the predicate has to answer for.
 *
 * Clerk is the one thing faked, the shape
 * `tests/integration/feature-flag-gating.test.ts` uses, because there is no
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

/**
 * `revalidateTag` throws outside a Next request scope, and the branding write
 * flushes ADR-0004's tenant cache after it commits. What it flushed is
 * `tests/integration/branding-route.test.ts`'s subject, not this file's.
 */
vi.mock("next/cache", () => ({
  revalidateTag: () => {},
}));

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

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { listAuditLogs, findAuditLog, writeAuditLog } = await import("@/modules/audit");
const { GET } = await import("@/app/api/audit-logs/route");
const { GET: GET_ENTRY } = await import("@/app/api/audit-logs/[id]/route");
const { PATCH: PATCH_BRANDING } = await import("@/app/api/branding/route");
const { mirrorMembership } = await import("../helpers/mirror");

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_ADMIN = "org:barangay_admin";

/** Everything the journey's actor holds: reading the trail, and changing branding. */
const ADMIN_PERMISSIONS = ["org:audit:read", "org:branding:read", "org:branding:update"];

const AUDIT_PATH = "/api/audit-logs";

/** The reader who drives every route here. */
const READER_CLERK_ID = "user_2admin";

/**
 * Somebody else, who acted once and is never the reader. The two are separate
 * so that deactivating the actor or moving their role does not deactivate or
 * move the person doing the reading — §16.5 refuses an inactive actor's own
 * request, which would prove the wrong thing.
 */
const SUBJECT_CLERK_ID = "user_2clerk";

/** Example City's member, who must never be reachable through San Roque's trail. */
const OUTSIDER_CLERK_ID = "user_2outsider";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let readerId = "";
let subjectId = "";
let outsiderId = "";

type EntryPayload = {
  id: string;
  action: string;
  actor: AuditActor;
  actorRole: string | null;
  correlationId: string | null;
  /** #104's rendered diff, which is what the wire carries instead of the columns. */
  changes: RenderedAuditDiff;
};

type ListBody = { data?: { entries: EntryPayload[] }; error?: { code: string } };
type EntryBody = { data?: EntryPayload; error?: { code: string } };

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

/** The signed-in reader, as Clerk would assert them and as the mirror holds them. */
async function signIn(): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.session = {
    userId: READER_CLERK_ID,
    orgId: SAN_ROQUE_ORG,
    orgRole: MUNICIPAL_ADMIN,
    orgPermissions: ADMIN_PERMISSIONS,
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

const readTrail = async (limit = 20) =>
  GET(new Request(`${await urlFor(AUDIT_PATH)}&limit=${limit}`));

const readEntry = async (id: string) =>
  GET_ENTRY(new Request(await urlFor(`${AUDIT_PATH}/${id}`)), {
    params: Promise.resolve({ id }),
  });

/**
 * A context of the kind the routes build, for driving the repository directly
 * — the shape `tests/integration/tenant-isolation.test.ts` uses.
 */
function contextFor(municipalityId: string): ScopedRequestContext {
  return {
    municipalityId,
    clerkUserId: READER_CLERK_ID,
    organizationId: SAN_ROQUE_ORG,
    actorId: readerId,
    actorRole: MUNICIPAL_ADMIN,
    permissions: ADMIN_PERMISSIONS,
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: null,
  };
}

/**
 * An audit row written through the real writer, so what the reads below are run
 * against is what the application produces rather than a hand-built row (§46).
 */
function write(event: {
  actorId: string | null;
  actorRole: string | null;
  action: string;
  municipalityId?: string;
}) {
  return writeAuditLog(
    {
      municipalityId: event.municipalityId ?? sanRoqueId,
      actorId: event.actorId,
      actorRole: event.actorRole,
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    },
    db,
    { entityType: "municipality", entityId: sanRoqueId, action: event.action },
  );
}

const entryFor = (body: ListBody, action: string) =>
  body.data?.entries.find((entry) => entry.action === action);

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});

  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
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

  const [seededBarangay] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .orderBy(barangays.name)
    .limit(1);

  barangayOne = seededBarangay!.id;

  readerId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: READER_CLERK_ID,
    role: MUNICIPAL_ADMIN,
  });
  subjectId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: SUBJECT_CLERK_ID,
    role: BARANGAY_ADMIN,
    barangayId: barangayOne,
  });
  outsiderId = await mirrorMembership(db, {
    clerkOrgId: EXAMPLE_CITY_ORG,
    clerkUserId: OUTSIDER_CLERK_ID,
    role: MUNICIPAL_ADMIN,
  });

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
});

afterAll(async () => {
  // Two pools: the branding write commits with its audit row through the
  // direct endpoint (§84, CODING_STANDARDS 4.3), which is a second client.
  await Promise.all([closeClient(db), closeClient(transactionalDb())]);
});

describe("an entry a signed-in administrator wrote", () => {
  it("names them, and carries the correlation id their own mutation answered with", async () => {
    await signIn();

    // Exercise the production INFO stream without editing the shared test env.
    const configured = environment.serverEnv();
    const configuredLevel = vi.spyOn(environment, "serverEnv").mockReturnValue({
      ...configured,
      LOG_LEVEL: "info",
    });
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    let mutation: Response;
    let completion: Record<string, unknown> | undefined;

    try {
      mutation = await PATCH_BRANDING(
        new Request(await urlFor("/api/branding"), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ appName: "San Roque Portal" }),
        }),
      );
      completion = logged.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .find((line) => line.event === "api.request.completed");
    } finally {
      configuredLevel.mockRestore();
      logged.mockRestore();
    }

    expect(mutation.status).toBe(200);

    // The id the response carried, which is the id the middleware minted for
    // this request (§86, CODING_STANDARDS 2.2, 7.3).
    const correlationId = mutation.headers.get(CORRELATION_HEADER);

    expect(correlationId).toMatch(/^[0-9a-f-]{36}$/);

    const entry = entryFor(await (await readTrail()).json(), "branding.updated");

    expect(entry).toBeDefined();
    // Something a reader can identify: the account, not a primary key. The
    // mirror holds no name (§16.2), which is why §56's staff list shows the
    // same identifier.
    expect(entry!.actor).toEqual({
      kind: "USER",
      clerkUserId: READER_CLERK_ID,
      status: "ACTIVE",
    });
    expect(entry!.actorRole).toBe(MUNICIPAL_ADMIN);
    expect(entry!.correlationId).toBe(correlationId);
    expect(completion).toMatchObject({
      level: "info",
      correlationId,
      status: 200,
      method: "PATCH",
      durationMs: expect.any(Number),
    });
  });

  it("says what changed, in the reader's words and with no column name (#104)", async () => {
    await signIn();

    const mutation = await PATCH_BRANDING(
      new Request(await urlFor("/api/branding"), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // Two fields, one of them cleared, so the entry has both a value that
        // moved and a value that went away (§46).
        body: JSON.stringify({ appName: "San Roque Portal", headerText: null }),
      }),
    );

    expect(mutation.status).toBe(200);

    const entry = entryFor(await (await readTrail()).json(), "branding.updated");

    expect(entry).toBeDefined();
    // An edit, so there is a before side to show.
    expect(entry!.changes.hasPrevious).toBe(true);

    const appName = entry!.changes.fields.find((field) => field.field === "appName");

    expect(appName?.label).toBe("Application name");
    expect(appName?.next).toEqual({ kind: "TEXT", text: "San Roque Portal" });

    // A cleared value is a case of its own, not a blank string.
    const headerText = entry!.changes.fields.find((field) => field.field === "headerText");

    expect(headerText?.label).toBe("Header text");
    expect(headerText?.next).toEqual({ kind: "NONE" });

    // The three columns themselves do not travel: the diff is rendered at
    // serialisation and there is no raw copy beside it (§73).
    expect(entry).not.toHaveProperty("previousValues");
    expect(entry).not.toHaveProperty("newValues");
    expect(entry).not.toHaveProperty("changedFields");
  });

  it("resolves the same actor when the entry is fetched on its own", async () => {
    const row = await write({
      actorId: subjectId,
      actorRole: BARANGAY_ADMIN,
      action: "municipality.updated",
    });

    await signIn();

    const body = (await (await readEntry(row.id)).json()) as EntryBody;

    expect(body.data?.actor).toEqual({
      kind: "USER",
      clerkUserId: SUBJECT_CLERK_ID,
      status: "ACTIVE",
    });
  });
});

describe("the role an entry reports", () => {
  it("is the one the row recorded, and does not move when the actor's does", async () => {
    await write({
      actorId: subjectId,
      actorRole: BARANGAY_ADMIN,
      action: "municipality.updated",
    });

    // The promotion §46 exists to survive: Clerk says they are a municipal
    // administrator now, and the mirror is updated to match.
    await db.update(users).set({ role: MUNICIPAL_ADMIN }).where(eq(users.id, subjectId));

    const { entries } = await listAuditLogs(contextFor(sanRoqueId), db, { limit: 20, offset: 0 });
    const [entry] = entries;

    expect(entry!.actorRole).toBe(BARANGAY_ADMIN);
    // Still the same person, read through the mirror as it stands now.
    expect(entry!.actor).toMatchObject({ kind: "USER", clerkUserId: SUBJECT_CLERK_ID });
  });
});

describe("a barangay-scoped reader", () => {
  it("still sees who acted, even when the actor belongs to no barangay", async () => {
    // The entry is the barangay's own, so it is in their trail. Its actor is
    // the municipal administrator, who has no barangay at all — resolving the
    // actor through the *reader's* scope rather than the tenant's would leave
    // every entry a municipal officer wrote anonymous to the staff whose own
    // records it describes. That is why the join carries `tenantOwned` and not
    // `actorScoped`.
    await writeAuditLog(
      {
        municipalityId: sanRoqueId,
        actorId: readerId,
        actorRole: MUNICIPAL_ADMIN,
        correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      },
      db,
      {
        entityType: "barangay",
        entityId: barangayOne,
        action: "barangay.updated",
        barangayId: barangayOne,
      },
    );

    const scoped: ScopedRequestContext = {
      ...contextFor(sanRoqueId),
      clerkUserId: SUBJECT_CLERK_ID,
      actorId: subjectId,
      actorRole: BARANGAY_ADMIN,
      scope: { kind: "BARANGAY", barangayId: barangayOne },
    };

    const { entries } = await listAuditLogs(scoped, db, { limit: 20, offset: 0 });
    const [entry] = entries;

    expect(entry!.actor).toEqual({
      kind: "USER",
      clerkUserId: READER_CLERK_ID,
      status: "ACTIVE",
    });
    expect(entry!.actorRole).toBe(MUNICIPAL_ADMIN);
  });
});

describe("an entry with no actor to resolve", () => {
  it("renders from its role alone, and is neither dropped nor an unknown user", async () => {
    // Every writer before Phase 5 left `actor_id` null, and the membership
    // webhook still does: a role, a correlation id, and no user row to join.
    await write({ actorId: null, actorRole: MUNICIPAL_ADMIN, action: "branding.updated" });

    const { entries } = await listAuditLogs(contextFor(sanRoqueId), db, { limit: 20, offset: 0 });

    expect(entries).toHaveLength(1);
    expect(entries[0]!.actor).toEqual({ kind: "ROLE_ONLY" });
    expect(entries[0]!.actorRole).toBe(MUNICIPAL_ADMIN);
  });

  it("reads as the system when the row records no role either", async () => {
    await write({ actorId: null, actorRole: null, action: "feature_flag.updated" });

    const { entries } = await listAuditLogs(contextFor(sanRoqueId), db, { limit: 20, offset: 0 });
    const [entry] = entries;

    expect(entry!.actor).toEqual({ kind: "SYSTEM" });
    expect(entry!.actorRole).toBeNull();
  });
});

describe("a staff member who has since been deactivated", () => {
  it("is still named by their old entries, and reported as inactive", async () => {
    await write({
      actorId: subjectId,
      actorRole: BARANGAY_ADMIN,
      action: "municipality.updated",
    });

    // §56.2's deactivation keeps the row; the resolution must not filter on it.
    await db.update(users).set({ status: "INACTIVE" }).where(eq(users.id, subjectId));

    const { entries } = await listAuditLogs(contextFor(sanRoqueId), db, { limit: 20, offset: 0 });
    const [entry] = entries;

    expect(entry!.actor).toEqual({
      kind: "USER",
      clerkUserId: SUBJECT_CLERK_ID,
      status: "INACTIVE",
    });
  });
});

describe("an actor_id naming another municipality's member", () => {
  it("resolves to nobody rather than to them (§15, §79)", async () => {
    // `audit_logs.actor_id` carries no foreign key, so this row is one the
    // database will store: a bad backfill, or a bug in a later writer.
    const row = await write({
      actorId: outsiderId,
      actorRole: MUNICIPAL_ADMIN,
      action: "municipality.updated",
    });

    await signIn();

    const response = await readEntry(row.id);
    const raw = await response.text();

    // The entry is served — it is San Roque's own row — but nothing about
    // Example City's member is in the answer.
    expect(response.status).toBe(200);
    expect(raw).not.toContain(OUTSIDER_CLERK_ID);
    expect(raw).not.toContain(outsiderId);
    expect((JSON.parse(raw) as EntryBody).data?.actor).toEqual({ kind: "ROLE_ONLY" });
  });

  it("still reads as somebody rather than as the system when the row recorded no role", async () => {
    // The narrow case `SYSTEM` must not swallow this one: the row named an
    // actor this tenant cannot resolve, so saying nobody performed the event
    // would be a false statement rather than a missing one.
    await write({ actorId: outsiderId, actorRole: null, action: "municipality.updated" });

    const { entries } = await listAuditLogs(contextFor(sanRoqueId), db, { limit: 20, offset: 0 });
    const [entry] = entries;

    expect(entry!.actor).toEqual({ kind: "ROLE_ONLY" });
    expect(entry!.actorRole).toBeNull();
  });

  it("is not reachable through the single-entry lookup either", async () => {
    const entry = await findAuditLog(
      contextFor(sanRoqueId),
      db,
      (
        await write({
          actorId: outsiderId,
          actorRole: MUNICIPAL_ADMIN,
          action: "municipality.updated",
        })
      ).id,
    );

    expect(entry!.actor).toEqual({ kind: "ROLE_ONLY" });
  });
});

describe("a page of entries", () => {
  it("resolves every actor in one statement, whatever the page size", async () => {
    for (let index = 0; index < 25; index += 1) {
      await write({
        // Alternating, so the page mixes all three cases and a per-entry
        // lookup would have plenty to do.
        actorId: index % 3 === 0 ? subjectId : index % 3 === 1 ? readerId : null,
        actorRole: index % 3 === 2 ? null : BARANGAY_ADMIN,
        action: "municipality.updated",
      });
    }

    const context = contextFor(sanRoqueId);
    // The driver's own entry point, which every drizzle statement goes through.
    const query = vi.spyOn(db.$client, "query");

    const one = await listAuditLogs(context, db, { limit: 1, offset: 0 });
    const statementsForOne = query.mock.calls.length;

    query.mockClear();

    const many = await listAuditLogs(context, db, { limit: 25, offset: 0 });
    const statementsForMany = query.mock.calls.length;

    query.mockRestore();

    expect(one.entries).toHaveLength(1);
    expect(many.entries).toHaveLength(25);
    // Two, not one, since #106: the page and the count that pages it, issued
    // together. What is under test is that neither grows with the page.
    expect(statementsForOne).toBe(2);
    // The property, rather than the number: resolution is part of the statement
    // that produced the rows, so the cost of a page does not grow with it.
    expect(statementsForMany).toBe(statementsForOne);

    expect(many.entries.filter((entry) => entry.actor.kind === "USER")).toHaveLength(17);
    expect(many.entries.filter((entry) => entry.actor.kind === "SYSTEM")).toHaveLength(8);
  });
});
