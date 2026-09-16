import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket 133 end to end (PRD §21.3, §21.4, §22.1, §46, §54, §62, §64, §73,
 * §82, §85): **a reader who may read §46's trail and may export can take a
 * filtered view of it out as CSV — through the viewer's own redaction.**
 *
 * It runs against the local Postgres through the real route handlers, so
 * §62's pipeline, §21.3's permissions, §22.1's scope and §85's error contract
 * are the production ones. Clerk is the one thing faked, at the SDK boundary
 * (§16.1). The harness is `tests/integration/audit-trail-viewer.test.ts`'s,
 * because the subject is the same trail and a second shape of fixture would be
 * a second trail to keep in step.
 *
 * ## What only this suite can prove
 *
 * 1. **The file's rows are the viewer's rows, in the same order** — asserted by
 *    reading both endpoints with the same address, in the same request, and
 *    comparing. Nothing short of running both can say that.
 * 2. **A value the screen withholds is absent from the file** over the real
 *    renderer and a real row: `tests/unit/audit-export-redaction.test.ts` holds
 *    the projection to it, and this holds the *route* to it.
 * 3. **The entry exists before the body is read**, asserted by holding the
 *    `Response` and reading the trail without touching `response.body`.
 * 4. **The refusals**, over the real authorizer — including the
 *    MICS-deactivated actor, who is refused at the session seam before any of
 *    ticket 133's code runs (CODING_STANDARDS 1.8; there is deliberately no
 *    second `users.status` read in the export).
 * 5. **Another municipality's entries are not in the file**, which is the
 *    tenant predicate and not anything this handler filtered.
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

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { permissionsForRole } = await import("@/lib/authorization/role-matrix");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { buildAuditDiff, openAuditTrailExport, writeAuditLog } = await import("@/modules/audit");
const { auditActionLabel, auditEntityLabel } = await import("@/modules/audit/contract");
const { auditTrailQuery } = await import("@/modules/audit/list-contract");
const { CSV_BOM, AUDIT_TRAIL_EXPORT_ACTION, REPORT_EXPORT_ENTITY_TYPE } = await import(
  "@/modules/reports"
);
const { AUDIT_EXPORT_HEADER } = await import("@/app/api/audit-logs/export/payload");
const { GET: EXPORT_TRAIL } = await import("@/app/api/audit-logs/export/route");
const { GET: READ_TRAIL } = await import("@/app/api/audit-logs/route");
const { mirrorMembership } = await import("../helpers/mirror");

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

const TRAIL_PATH = "/api/audit-logs";
const EXPORT_PATH = "/api/audit-logs/export";

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b62";

const READER_CLERK_ID = "user_2reader";

/** A real §51 contact detail, distinctive enough that a substring search for
 * it cannot match anything incidental (§73). */
const MOBILE_NUMBER = "+639171234567";
/** §46's one `restrictedTo` field: an invitee's address, which §21.3 serves
 * only to a holder of `org:user:invite`. */
const EMAIL_ADDRESS = "invitee.7f3b@example.test";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let barangayTwo = "";
let readerId = "";

type ErrorBody = { error?: { code: string; message: string; correlationId: string } };

type TrailBody = {
  data?: {
    entries: {
      id: string;
      action: string;
      entityType: string;
      createdAt: string;
      subject: { kind: string; name: string | null };
      changes: { fields: { label: string }[] };
    }[];
    total: number;
  };
  error?: { code: string };
};

function beginRequest(host: string, path: string): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * The signed-in reader, holding exactly what §21.3 gives their role — read
 * from the matrix rather than listed, so a grant moved there moves what this
 * suite expects rather than leaving a fixture asserting yesterday's matrix.
 * That matters more here than usual: the whole of the second refusal below is
 * that a barangay administrator holds `org:audit:read` and not
 * `org:report:export`.
 */
async function signIn(
  role: string,
  options: {
    clerkUserId?: string;
    orgId?: string;
    barangayId?: string | null;
    /** §56.2's deactivation, in the mirror rather than in Clerk — which is the
     * whole point of the case it exists for. */
    status?: "ACTIVE" | "INACTIVE";
  } = {},
): Promise<string> {
  const clerkUserId = options.clerkUserId ?? READER_CLERK_ID;

  beginRequest(SAN_ROQUE_HOST, EXPORT_PATH);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.orgId ?? SAN_ROQUE_ORG,
    orgRole: role,
    orgPermissions: [...permissionsForRole(role as never)],
  };
  clerk.publicMetadata = {};

  return mirrorMembership(db, {
    clerkOrgId: options.orgId ?? SAN_ROQUE_ORG,
    clerkUserId,
    role,
    barangayId: options.barangayId ?? null,
    status: options.status ?? "ACTIVE",
  });
}

/** A request through a handler, with ADR-0004's key on the URL. */
async function call(
  handler: (request: Request) => Promise<Response>,
  path: string,
  search = "",
  options: { withKey?: boolean } = {},
): Promise<Response> {
  const url = new URL(`http://${request.headers.get("host")}${path}${search}`);
  const key = await currentScopeKey();

  if (key !== null && options.withKey !== false) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return handler(new Request(url));
}

const exportAt = (search = "", options: { withKey?: boolean } = {}) =>
  call(EXPORT_TRAIL, EXPORT_PATH, search, options);

async function readTrail(search = ""): Promise<TrailBody> {
  const response = await call(READ_TRAIL, TRAIL_PATH, search);

  return (await response.json()) as TrailBody;
}

/**
 * The file, as a caller receives it: the bytes, and the text decoded from them.
 *
 * The **bytes** rather than `response.text()`, and that is not fussiness.
 * `Response.text()` decodes with a `TextDecoder` whose `ignoreBOM` is false, so
 * it silently strips the byte-order mark — a test written against it would
 * report the mark as present whether it was there or not, which is the one
 * claim about this file that cannot be checked any other way.
 */
async function exportedFile(
  search = "",
): Promise<{ response: Response; body: string; bytes: Uint8Array }> {
  const response = await exportAt(search);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

  expect(response.status, body.slice(0, 200)).toBe(200);

  return { response, body, bytes };
}

/**
 * The file parsed the way a spreadsheet parses it.
 *
 * The same reader as `tests/unit/report-csv.test.ts`, written again here rather
 * than shared: that file is *about* the encoder and this one is a consumer of
 * it, and a bug in a shared reader would hide itself from both.
 */
function parseCsv(document: string): string[][] {
  const body = document.startsWith(CSV_BOM) ? document.slice(CSV_BOM.length) : document;
  const records: string[][] = [];

  let record: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < body.length; ) {
    const character = body[index]!;

    if (quoted) {
      if (character === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          quoted = false;
          index += 1;
        }
        continue;
      }

      field += character;
      index += 1;
      continue;
    }

    if (character === '"' && field === "") {
      quoted = true;
      index += 1;
    } else if (character === ",") {
      record.push(field);
      field = "";
      index += 1;
    } else if (body.startsWith("\r\n", index)) {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      index += 2;
    } else {
      field += character;
      index += 1;
    }
  }

  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

/** The data rows of the file — everything under the header. */
const dataRows = (body: string): string[][] => parseCsv(body).slice(1);

/**
 * An entry written through the real writer, so the reads below run against
 * what the application produces rather than against a hand-built row (§46).
 *
 * `createdAt` is the writer's own, so the fixtures below are ordered by the
 * sequence they are written in and the trail's `created_at desc, id desc`
 * puts them back newest first — the id being UUID v7 is what breaks the tie
 * between two written in the same millisecond (ADR-0003).
 */
function write(event: {
  entityType: string;
  entityId: string | null;
  action: string;
  actorId?: string | null;
  barangayId?: string | null;
  municipalityId?: string;
  diff?: Parameters<typeof writeAuditLog>[2]["diff"];
}) {
  return writeAuditLog(
    {
      municipalityId: event.municipalityId ?? sanRoqueId,
      actorId: event.actorId === undefined ? readerId : event.actorId,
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

const RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";
const OTHER_RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a2";
const INVITATION_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000f1";

/**
 * San Roque's trail, written so no assertion below can be vacuously true.
 *
 * Two barangays, so a barangay scope and §46's barangay filter each have
 * something to exclude. Several entity types and actions, so the filters
 * narrow and the labels are exercised. And two entries carrying values §73
 * withholds — §53's merge with a real mobile number, and an invitation with a
 * real email address — which are what the redaction cases read.
 */
async function writeTrail(): Promise<void> {
  await write({
    entityType: "resident",
    entityId: RESIDENT_ID,
    action: "resident.created",
    barangayId: barangayOne,
    diff: buildAuditDiff(null, { lastName: "Dela Cruz", firstName: "Ana" }),
  });
  await write({
    entityType: "resident",
    entityId: OTHER_RESIDENT_ID,
    action: "resident.updated",
    barangayId: barangayTwo,
    diff: buildAuditDiff({ lastName: "Cruz" }, { lastName: "Peña" }),
  });
  await write({
    entityType: "user_invitation",
    entityId: INVITATION_ID,
    action: "user.invited",
    barangayId: barangayOne,
    diff: buildAuditDiff(null, {
      emailAddress: EMAIL_ADDRESS,
      role: BARANGAY_EMPLOYEE,
    }),
  });
  await write({
    entityType: "resident",
    entityId: RESIDENT_ID,
    action: "resident.merged",
    barangayId: barangayOne,
    // §53's merge records the survivor's whole §39 record, mobile number
    // included (ticket 96) — the row that makes the redaction real.
    diff: buildAuditDiff(
      { mobileNumber: null, lastName: "Cruz" },
      { mobileNumber: MOBILE_NUMBER, lastName: "Dela Cruz" },
    ),
  });
  // Another municipality's, which no San Roque reader may ever see (§15, §61).
  await write({
    municipalityId: exampleCityId,
    entityType: "resident",
    entityId: OTHER_RESIDENT_ID,
    action: "resident.archived",
    actorId: null,
    diff: buildAuditDiff({ status: "ACTIVE" }, { status: "ARCHIVED" }),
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
  featureFlagRowCache.clear();

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];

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

  await db.delete(users);

  const seeded = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .orderBy(barangays.name)
    .limit(2);

  barangayOne = seeded[0]!.id;
  barangayTwo = seeded[1]!.id;

  readerId = await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: READER_CLERK_ID,
    role: MUNICIPAL_ADMIN,
  });

  await writeTrail();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

/* -------------------------------------------------------------------------
 * The file is the viewer, written down
 * ---------------------------------------------------------------------- */

/** What identifies a row on both sides: the action in the reader's words, and
 * what the entry is about. Compared as a sequence, so the order is asserted
 * with the contents. */
function viewerRows(body: TrailBody): string[] {
  return (body.data?.entries ?? []).map(
    (entry) => `${auditActionLabel(entry.action)}|${entry.subject.kind}|${entry.subject.name ?? ""}`,
  );
}

const fileRows = (body: string): string[] =>
  dataRows(body).map((row) => `${row[1]}|${row[2]}|${row[3]}`);

describe("the file holds the viewer's rows, in the viewer's order (§46, §54)", () => {
  it.each([
    ["no filters at all", ""],
    ["§46's action filter", "?action=resident.merged"],
    ["§46's entity type filter", "?entityType=resident"],
    ["§46's actor filter", `?actor=user:${READER_CLERK_ID}`],
    ["an actor nobody answers to", "?actor=user:user_2nobody"],
    ["a date window that includes everything", "?recordedFrom=2000-01-01"],
    ["a date window that excludes everything", "?recordedTo=2000-01-01"],
    ["a filter combination that matches nothing", "?action=resident.merged&entityType=user"],
  ])("agrees with the trail for %s", async (_label, search) => {
    await signIn(MUNICIPAL_ADMIN);

    /*
      The same address to both endpoints, in the same signed-in request: the
      route parses one contract, so this is the two of them answering it.

      The trail is read **first**, and sequentially, because §46's trail is
      the one set in MICS whose export changes it: the release appends an
      entry of its own. The route opens its walk before writing that entry, so
      the file holds the trail as the viewer had just described it — which is
      exactly the claim, and would be untestable if the two ran concurrently.
    */
    const trail = await readTrail(search);
    const file = await exportedFile(search);

    expect(fileRows(file.body)).toEqual(viewerRows(trail));
    // And the count agrees with the trail's own total, which is what makes the
    // comparison above a comparison of whole sets rather than of a page.
    expect(dataRows(file.body)).toHaveLength(trail.data!.total);
  });

  it("is the whole filtered set and not the page the address asked for", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const trail = await readTrail("?limit=2");
    const { body } = await exportedFile("?limit=2");

    // The viewer is paged; the file is not. `limit` and `offset` take no part
    // in the export, and nothing they can be set to widens it.
    expect(trail.data!.entries).toHaveLength(2);
    expect(dataRows(body)).toHaveLength(trail.data!.total);
    expect(trail.data!.total).toBe(4);
  });

  it("carries the headings the viewer's columns are, and nothing a reader must decode", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile();

    expect(parseCsv(body)[0]).toEqual([...AUDIT_EXPORT_HEADER]);
  });

  it("names actions and record types in the reader's vocabulary", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile("?action=resident.merged");
    const [row] = dataRows(body);

    expect(row![1]).toBe(auditActionLabel("resident.merged"));
    expect(row![2]).toBe(auditEntityLabel("resident"));
    // The stored keys reach no cell (ticket 104's rule, carried into the file).
    expect(body).not.toContain("resident.merged");
    expect(body).not.toContain("mobileNumber");
  });
});

/* -------------------------------------------------------------------------
 * §73: what the screen withholds, the file withholds
 * ---------------------------------------------------------------------- */

describe("a value restricted on screen is restricted in the file (§73)", () => {
  it("keeps §53's merged mobile number out of the file for a municipal administrator", async () => {
    // The widest tenant reader there is: they hold every organization
    // permission, and `WITHHELD` is unconditional — stronger than
    // `restrictedTo`, and the reason §53's merge can store a real number at
    // all.
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile();

    expect(body).not.toContain(MOBILE_NUMBER);
    // The *fact* of the change still travels, which is the convention §73
    // settled: the field is named and the value is not.
    expect(body).toContain("Mobile number: None → Not shown");
  });

  it("agrees with the screen about that entry, field for field", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const search = "?action=resident.merged";
    const trail = await readTrail(search);
    const file = await exportedFile(search);

    // The screen's labels for the same entry, so the file is not merely
    // withholding something — it is withholding exactly what the viewer does.
    expect(trail.data!.entries[0]!.changes.fields.map((field) => field.label)).toEqual([
      "Mobile number",
      "Last name",
    ]);
    expect(dataRows(file.body)[0]![6]).toBe(
      "Mobile number: None → Not shown\nLast name: Cruz → Dela Cruz",
    );
  });

  it("omits a restricted field entirely for the reader §21.3 withholds it from", async () => {
    // §78's municipal employee: `org:audit:read` and `org:report:export`, and
    // no `org:user:invite` — so §46's invitation entry loses its address.
    await signIn(MUNICIPAL_EMPLOYEE, { clerkUserId: "user_2employee" });

    const { body } = await exportedFile();

    expect(body).not.toContain(EMAIL_ADDRESS);
    // Absent, not blanked: a reader who may not see it is not told there is
    // something not to see.
    expect(body).not.toContain("Email address");
    // The rest of the entry is still there, so the row is still a row.
    expect(body).toContain("Role: Barangay Employee");
  });

  it("serves it to the reader §21.3 does entitle to it", async () => {
    // The mirror image, so the case above cannot pass because the rendering is
    // broken for everybody.
    await signIn(MUNICIPAL_ADMIN);

    expect((await exportedFile()).body).toContain(EMAIL_ADDRESS);
  });
});

/* -------------------------------------------------------------------------
 * §22.1 and §61: the scope, and the tenant
 * ---------------------------------------------------------------------- */

describe("the file is bounded by the reader's scope and their tenant", () => {
  it("holds no other municipality's entries", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile();

    // Example City's archival is in the table and in nobody's file here. The
    // predicate is the repository's and this handler filtered nothing.
    expect(body).not.toContain(auditActionLabel("resident.archived"));
    expect(dataRows(body)).toHaveLength(4);
  });

  /**
   * §22.1's barangay scope, driven through the repository rather than the
   * route — and the reason is a fact about §21.3 worth writing down.
   *
   * **No barangay-scoped role holds `org:report:export` today.** `resolveScope`
   * takes the scope from the *role*, so a `BARANGAY` scope belongs to a
   * barangay administrator or a barangay employee, and
   * `src/lib/authorization/role-matrix.ts` gives neither the export grant. A
   * barangay-scoped export is therefore unreachable over HTTP right now, which
   * is what the refusal cases below assert.
   *
   * That makes the predicate worth pinning here anyway rather than not at all:
   * the export composes the same `auditTrailWhere` the viewer does, so the day
   * §21.3 grants a barangay role the export the scope already holds — and if
   * the predicate ever stopped applying it, nothing else in this suite would
   * notice.
   */
  const barangayScoped = (barangayId: string) =>
    ({
      municipalityId: sanRoqueId,
      clerkUserId: "user_2posted",
      organizationId: SAN_ROQUE_ORG,
      actorId: readerId,
      actorRole: BARANGAY_ADMIN,
      permissions: ["org:audit:read", "org:report:export"],
      scope: { kind: "BARANGAY", barangayId },
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    }) as never;

  async function walk(context: never, search: Record<string, string> = {}) {
    const query = auditTrailQuery.parse(search);
    const ids: string[] = [];

    for await (const page of await openAuditTrailExport(context, db, query)) {
      for (const entry of page) ids.push(entry.id);
    }

    return ids;
  }

  it("would give a barangay-scoped reader their own barangay's entries", async () => {
    expect(await walk(barangayScoped(barangayTwo))).toHaveLength(1);
  });

  it("does not let §46's barangay filter widen a barangay reader's file", async () => {
    // Naming another unit is the intersection of two barangays, which is
    // nothing — the repository applies the scope first (§22.1, §61).
    expect(await walk(barangayScoped(barangayTwo), { barangayId: barangayOne })).toEqual([]);
  });

  it("ignores a municipalityId a caller appends to the address", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // zod strips what the contract does not name, and the hostname decides the
    // tenant either way (§14, §80, CODING_STANDARDS 1.1).
    const { body } = await exportedFile(`?municipalityId=${exampleCityId}`);

    expect(dataRows(body)).toHaveLength(4);
    expect(body).not.toContain(auditActionLabel("resident.archived"));
  });
});

/* -------------------------------------------------------------------------
 * §21.3 and §56.2: who is refused
 * ---------------------------------------------------------------------- */

describe("the export is refused where §21.3 says so", () => {
  async function refusal(response: Response): Promise<string> {
    const body = (await response.json()) as ErrorBody;

    return body.error?.code ?? `no error, status ${response.status}`;
  }

  it("refuses a reader who may read the trail and may not export it", async () => {
    // §21.3's barangay administrator: `org:audit:read` and no
    // `org:report:export`. The case the two-permission pairing exists for.
    await signIn(BARANGAY_ADMIN, { clerkUserId: "user_2barangay", barangayId: barangayOne });

    const response = await exportAt();

    expect(response.status).toBe(403);
    expect(await refusal(response)).toBe("FORBIDDEN");
  });

  it("refuses a reader who may not read the trail at all", async () => {
    await signIn(BARANGAY_EMPLOYEE, { clerkUserId: "user_2employee2", barangayId: barangayOne });

    expect(await refusal(await exportAt())).toBe("FORBIDDEN");
  });

  it("refuses a user deactivated in MICS while their session is still valid", async () => {
    /*
      §56.2, and the seam is `resolveSession`'s rather than anything in this
      route: `readAccountStatus` runs before the hostname resolves and
      `isActiveMembership` again against the membership serving the request
      (`src/modules/auth/account-status.ts`). A second `users.status` read here
      is precisely what CODING_STANDARDS 1.8 forbids, so what ticket 133 adds
      for §54's "checked against the database as well as the session" is this
      test and no code.

      Clerk still asserts every one of the administrator's permissions on the
      token, which is what makes it a real case rather than a permission check
      in disguise.
    */
    await signIn(MUNICIPAL_ADMIN, { status: "INACTIVE" });

    const response = await exportAt();

    expect(response.status).toBe(403);
    expect(await refusal(response)).toBe("FORBIDDEN");
  });

  it("refuses a request that carries no scope key (ADR-0004)", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // `apiRoute` validates the key before the handler runs, so the refusal is
    // §85's validation failure rather than the authorizer's — the point is
    // that a file is not served either way.
    expect(await refusal(await exportAt("", { withKey: false }))).toBe("VALIDATION_FAILED");
  });

  it("answers a refusal as §85's JSON even though a success is a file", async () => {
    await signIn(BARANGAY_EMPLOYEE, { clerkUserId: "user_2employee3", barangayId: barangayOne });

    const response = await exportAt();

    // `apiRoute`'s catch is still in scope because nothing has been enqueued:
    // a caller always gets one of two well-formed things.
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
  });

  it("writes no audit entry for a refused export", async () => {
    await signIn(BARANGAY_ADMIN, { clerkUserId: "user_2barangay", barangayId: barangayOne });

    await exportAt();

    expect(await exportEntries()).toEqual([]);
  });
});

/* -------------------------------------------------------------------------
 * §46: the release is accounted for
 * ---------------------------------------------------------------------- */

type StoredEntry = {
  entityType: string;
  entityId: string | null;
  action: string;
  actorId: string | null;
  barangayId: string | null;
  municipalityId: string | null;
  newValues: unknown;
  changedFields: string[] | null;
};

/**
 * Every export entry in the trail, oldest first.
 *
 * Read straight from the table rather than through the viewer, because the
 * claims here are about *what was written and when* — a route would add §73's
 * restriction and §46's paging between the assertion and the fact. The
 * reader-facing question gets its own case at the end.
 */
async function exportEntries(): Promise<StoredEntry[]> {
  return (await db
    .select({
      entityType: auditLogs.entityType,
      entityId: auditLogs.entityId,
      action: auditLogs.action,
      actorId: auditLogs.actorId,
      barangayId: auditLogs.barangayId,
      municipalityId: auditLogs.municipalityId,
      newValues: auditLogs.newValues,
      changedFields: auditLogs.changedFields,
    })
    .from(auditLogs)
    .where(eq(auditLogs.action, AUDIT_TRAIL_EXPORT_ACTION))
    .orderBy(auditLogs.createdAt)) as StoredEntry[];
}

/** The one entry this export just wrote, and a failure naming how many there
 * were instead if it is not exactly one. */
async function onlyExportEntry(): Promise<StoredEntry> {
  const entries = await exportEntries();

  expect(entries.map((entry) => entry.action)).toEqual([AUDIT_TRAIL_EXPORT_ACTION]);

  return entries[0]!;
}

const recorded = (entry: StoredEntry) => entry.newValues as Record<string, unknown>;

describe("exporting the trail writes its own entry (§46, §64)", () => {
  it("records the release against ticket 132's own entity type", async () => {
    await signIn(MUNICIPAL_ADMIN);
    await exportedFile();

    const entry = await onlyExportEntry();

    expect(entry.entityType).toBe(REPORT_EXPORT_ENTITY_TYPE);
    // Null, and one of §46's legitimate nulls: a release has no single row
    // behind it.
    expect(entry.entityId).toBeNull();
    expect(entry.actorId).toBe(readerId);
    expect(entry.municipalityId).toBe(sanRoqueId);
    expect(recorded(entry).scope).toBe("MUNICIPALITY");
  });

  it("records the count, and it is the rows the file holds", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile("?entityType=resident");
    const entry = await onlyExportEntry();

    // Against the rows of the file this very request returned, not against a
    // number written down here: a count built over a predicate that diverged
    // from the walk's would fail here rather than mislead a reader months on.
    expect(recorded(entry).auditEntryCount).toBe(dataRows(body).length);
  });

  it("records a count of nobody as zero rather than omitting it", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile("?recordedTo=2000-01-01");

    expect(dataRows(body)).toEqual([]);

    const entry = await onlyExportEntry();

    // `buildAuditDiff` drops a value that did not move, and a release of
    // nothing must not be read as one of those.
    expect(recorded(entry).auditEntryCount).toBe(0);
    expect(entry.changedFields).toContain("auditEntryCount");
  });

  it("records the filters that were used and not the ones that exist", async () => {
    await signIn(MUNICIPAL_ADMIN);
    await exportedFile(`?action=resident.merged&barangayId=${barangayOne}`);

    const entry = await onlyExportEntry();

    expect(recorded(entry)["filter.action"]).toBe("resident.merged");
    expect(recorded(entry)["filter.barangayId"]).toBe(barangayOne);
    // A filter nobody set is absent rather than recorded as null.
    expect(entry.changedFields).not.toContain("filter.actor");
    expect(entry.changedFields).not.toContain("filter.recordedFrom");
  });

  it("records no window, because the file had none", async () => {
    await signIn(MUNICIPAL_ADMIN);
    await exportedFile("?limit=2&offset=1");

    const entry = await onlyExportEntry();

    // Recording them would claim a bound the file did not have.
    expect(entry.changedFields).not.toContain("filter.limit");
    expect(entry.changedFields).not.toContain("filter.offset");
  });

  it("writes the entry before a byte of the file is returned", async () => {
    await signIn(MUNICIPAL_ADMIN);

    // The `Response` is held and its body is deliberately *not* read: the
    // stream has produced nothing at this moment, so an entry found now was
    // written before the file was.
    const response = await exportAt();

    expect(response.status).toBe(200);

    const entry = await onlyExportEntry();

    expect(entry.action).toBe(AUDIT_TRAIL_EXPORT_ACTION);

    await response.body?.cancel();
  });

  it("writes exactly one entry per export, and it is readable in the viewer", async () => {
    await signIn(MUNICIPAL_ADMIN);
    await exportedFile();

    // Through the viewer, the way a reader meets it — labelled, and with the
    // filters and the count rendered rather than printed as keys.
    const trail = await readTrail(`?action=${AUDIT_TRAIL_EXPORT_ACTION}`);

    expect(trail.data!.total).toBe(1);
    expect(trail.data!.entries[0]!.subject.kind).toBe(auditEntityLabel(REPORT_EXPORT_ENTITY_TYPE));
    expect(trail.data!.entries[0]!.changes.fields.map((field) => field.label)).toContain(
      "Audit entries in this export",
    );
  });

  it("is never in its own file", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile();

    // The entry is written before the walk opens, so a reader's file describes
    // the trail as it was when they asked for it.
    expect(body).not.toContain("Audit trail exported");
    expect(dataRows(body)).toHaveLength(4);
  });
});

/* -------------------------------------------------------------------------
 * §54's file, and §82's streaming
 * ---------------------------------------------------------------------- */

describe("the file itself is this phase's, not a second implementation", () => {
  it("opens with the byte-order mark, so a spreadsheet reads ñ without repair", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { bytes, body } = await exportedFile();

    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    // And the reason it is there: the register holds names people have.
    expect(body).toContain("Peña");
  });

  it("is named for the municipality, the subject and the day", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { response } = await exportedFile();

    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="municipality-of-san-roque-audit-trail-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    // A file is never cached: §46's trail grows on every mutation.
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("separates records with CRLF and quotes a field holding a newline", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const { body } = await exportedFile("?action=resident.merged");

    // The merge's two changed fields are two lines of one cell, which is the
    // case RFC 4180's quoting exists for.
    expect(body).toContain('"Mobile number: None → Not shown\nLast name: Cruz → Dela Cruz"');
    expect(body.endsWith("\r\n")).toBe(true);
  });

  it("is the same file however small the pages the cursor walks", async () => {
    /*
      §82's keyset, driven directly so the page boundary is the test's rather
      than the route's: a file paged at one entry must be the file paged at a
      thousand. A fixture of a thousand entries would be a different test.

      No export is taken here, deliberately — one would append an entry
      between the two walks and the comparison would be of two different
      trails.
    */
    await signIn(MUNICIPAL_ADMIN);

    const context = await scopedContext();
    const query = auditTrailQuery.parse({});

    const walked = await collect(await openAuditTrailExport(context, db, query, { pageSize: 1 }));
    const unpaged = await collect(
      await openAuditTrailExport(context, db, query, { pageSize: 1_000 }),
    );

    expect(walked).toEqual(unpaged);
    // Every entry exactly once: a page boundary that repeated or dropped one
    // is what the keyset exists to make impossible.
    expect(new Set(walked).size).toBe(walked.length);
    expect(walked).toHaveLength(4);
  });

  /**
   * **The page boundary at sub-millisecond distances**, which is where a
   * keyset over a timestamp column goes wrong silently.
   *
   * `audit_logs.created_at` is `timestamp with time zone` at PostgreSQL's
   * default *microsecond* precision and is filled from `now()`, so a stored
   * value essentially never lands on a whole millisecond — while a JavaScript
   * `Date` holds only milliseconds. A cursor carried as a `Date` is therefore
   * the stored instant *rounded down*, and the next page's bound excludes
   * every entry between the rounded value and the real one: entries older than
   * the cursor, inside the set, skipped by every subsequent page, in a file
   * whose recorded count had already counted them.
   *
   * Ordinary fixtures do not catch it — four entries written back to back
   * usually land in four different milliseconds — so the rows here are written
   * with explicit microsecond timestamps that put the whole failure mode
   * inside one millisecond: three entries at `.123900`, `.123400` and
   * `.123000`, plus two sharing `.123400` exactly so the id tiebreak is
   * exercised too. Walked one at a time, every one of them must come back.
   */
  it("loses no entry to a page boundary inside a millisecond", async () => {
    await signIn(MUNICIPAL_ADMIN);

    const at = (microseconds: string) => sql`${`2026-01-02 03:04:05.${microseconds}+00`}::timestamptz`;

    await db.insert(auditLogs).values(
      ["123900", "123400", "123400", "123000", "122000"].map((microseconds, index) => ({
        municipalityId: sanRoqueId,
        entityType: "resident",
        entityId: RESIDENT_ID,
        action: "resident.updated",
        actorId: readerId,
        actorRole: MUNICIPAL_ADMIN,
        correlationId: CORRELATION_ID,
        changedFields: ["lastName"],
        previousValues: { lastName: `before-${index}` },
        newValues: { lastName: `after-${index}` },
        createdAt: at(microseconds) as never,
      })),
    );

    const context = await scopedContext();
    const query = auditTrailQuery.parse({});

    const walked = await collect(await openAuditTrailExport(context, db, query, { pageSize: 1 }));
    const unpaged = await collect(
      await openAuditTrailExport(context, db, query, { pageSize: 1_000 }),
    );

    // Nine: the four fixtures plus these five. A cursor truncated to the
    // millisecond answers with fewer, and says nothing about it.
    expect(walked).toHaveLength(9);
    expect(walked).toEqual(unpaged);
    expect(new Set(walked).size).toBe(walked.length);

    // And through the route, which is where a reader would have met the
    // truncation: the file holds what the entry says it holds.
    const { body } = await exportedFile();

    expect(dataRows(body)).toHaveLength(9);
    expect(recorded(await onlyExportEntry()).auditEntryCount).toBe(9);
  });
});

/** Every entry id a walk yields, in the order it yielded them. */
async function collect(pages: AsyncIterable<{ id: string }[]>): Promise<string[]> {
  const ids: string[] = [];

  for await (const page of pages) {
    for (const entry of page) ids.push(entry.id);
  }

  return ids;
}

/** The signed-in reader's own resolved context, for the cases that drive the
 * repository rather than the route. */
async function scopedContext() {
  const { resolveRequestContext } = await import("@/modules/auth");
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED") throw new Error(`unresolved: ${resolution.kind}`);

  return resolution.context as never;
}
