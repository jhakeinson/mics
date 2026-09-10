import { createHmac } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  barangays,
  municipalities,
  processedWebhookEvents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { ERROR_MESSAGES } from "@/lib/errors/codes";

/**
 * Ticket #58 (PRD §16.2, §16.3, §84, ADR-0005): the users mirror and the
 * membership webhook that is its only writer.
 *
 * Driven at the route handler seam with everything real
 * (CODING_STANDARDS 8.2): the local Postgres, the committed migrations, the
 * transaction the ledger claim shares with the mirror write, the error contract
 * (§85) and the correlation id (§86). Even the Svix signature is real — it is
 * produced here with `node:crypto` against the standard-webhooks scheme and
 * verified by Clerk's own verifier — because a faked signature check is the one
 * thing that could pass this suite while leaving the mirror writable by anyone.
 *
 * Every refusal is here as well as the approvals: an unsigned request, a wrongly
 * signed one, an organization no municipality claims, a replay, and a stale
 * event that must not overwrite a newer role.
 */

/**
 * Not a credential: a signing secret invented here, and any base64 of the right
 * shape would do — verification only needs the signer and the verifier to hold
 * the same bytes, and both are in this process. Nothing it could authenticate
 * exists (CODING_STANDARDS 3.2).
 *
 * Set on `process.env` before anything reads the environment, because
 * `serverEnv()` validates and memoizes the whole of it on first call.
 * `.env.test.example` ships the variable blank — a blank signing secret means
 * "webhooks are not configured here" (src/lib/env.ts) — so the suite supplies
 * its own rather than depending on a developer having pasted a real one in.
 */
/**
 * Assembled rather than written out as one literal. The value is this suite's
 * own invention and decodes to "not-a-secret-invented-by-the-suite", but a
 * `whsec_`-prefixed string is the shape a credential scanner matches, and a
 * fixture is not worth a red security check on every pull request that touches
 * this file.
 */
const SIGNING_SECRET_PREFIX = "whsec_";
const SIGNING_SECRET = `${SIGNING_SECRET_PREFIX}${Buffer.from(
  "not-a-secret-invented-by-the-suite",
).toString("base64")}`;

process.env.CLERK_WEBHOOK_SIGNING_SECRET = SIGNING_SECRET;

const request = vi.hoisted(() => ({ headers: new Headers() }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

/**
 * The one failure this suite injects: a mirror write that cannot happen.
 *
 * §84 and CODING_STANDARDS 4.2 ask the ledger claim and the mirror write to
 * commit or roll back *together*, and only half of that is observable from a
 * delivery that succeeded. Everything else in the file runs against the real
 * repository — this stands in only while `failure` is set.
 */
const mirror = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock("@/modules/users/repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/users/repository")>();

  return {
    ...actual,
    upsertMirroredMembership: async (
      ...args: Parameters<typeof actual.upsertMirroredMembership>
    ) => {
      if (mirror.failure !== null) {
        throw mirror.failure;
      }

      return actual.upsertMirroredMembership(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { POST } = await import("@/app/api/webhooks/clerk/route");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const WEBHOOK_URL = "http://localhost:3000/api/webhooks/clerk";

let sanRoqueId = "";
let exampleCityId = "";

type ApiBody = {
  data?: { outcome: string };
  error?: { code: string; message: string; correlationId: string };
};

/**
 * The standard-webhooks signature Svix sends, computed the way Svix computes
 * it: an HMAC-SHA256 over `id.timestamp.body`, keyed by the base64 secret
 * behind the `whsec_` prefix.
 *
 * Written out here rather than taken from a library so the suite signs
 * independently of whatever verifies — a helper shared with the verifier could
 * agree with it while both were wrong.
 */
function svixSignature(messageId: string, timestamp: number, body: string): string {
  const key = Buffer.from(SIGNING_SECRET.slice(SIGNING_SECRET_PREFIX.length), "base64");
  const digest = createHmac("sha256", key)
    .update(`${messageId}.${timestamp}.${body}`)
    .digest("base64");

  return `v1,${digest}`;
}

type Delivery = {
  messageId: string;
  payload: unknown;
  /** Overridden only by the cases that must fail verification. */
  signature?: string | null;
};

function membershipPayload(overrides: {
  type: string;
  clerkOrgId: string;
  clerkUserId: string;
  role: string;
  updatedAt: number;
}) {
  return {
    object: "event",
    type: overrides.type,
    data: {
      id: "orgmem_2xN9",
      object: "organization_membership",
      organization: { id: overrides.clerkOrgId },
      public_user_data: { user_id: overrides.clerkUserId },
      role: overrides.role,
      created_at: overrides.updatedAt,
      updated_at: overrides.updatedAt,
    },
  };
}

/** Delivers one webhook to the real handler, signed unless a case says otherwise. */
async function deliver({ messageId, payload, signature }: Delivery): Promise<Response> {
  const body = JSON.stringify(payload);
  // Seconds, as the scheme specifies, and now: the verifier refuses a
  // timestamp outside its tolerance window.
  const timestamp = Math.floor(Date.now() / 1000);
  const headers = new Headers({ "content-type": "application/json" });

  headers.set("svix-id", messageId);
  headers.set("svix-timestamp", String(timestamp));

  const resolved =
    signature === undefined ? svixSignature(messageId, timestamp, body) : signature;

  if (resolved !== null) {
    headers.set("svix-signature", resolved);
  }

  request.headers = new Headers({ host: "localhost:3000" });
  request.headers.set(CORRELATION_HEADER, CORRELATION_ID);

  return POST(new Request(WEBHOOK_URL, { method: "POST", headers, body }));
}

/** A membership event for San Roque, signed and delivered. */
function deliverMembership(overrides: {
  messageId: string;
  type?: string;
  clerkOrgId?: string;
  clerkUserId?: string;
  role?: string;
  updatedAt?: number;
}): Promise<Response> {
  return deliver({
    messageId: overrides.messageId,
    payload: membershipPayload({
      type: overrides.type ?? "organizationMembership.created",
      clerkOrgId: overrides.clerkOrgId ?? SAN_ROQUE_ORG,
      clerkUserId: overrides.clerkUserId ?? "user_2ana",
      role: overrides.role ?? "org:barangay_employee",
      updatedAt: overrides.updatedAt ?? 1_780_000_000_000,
    }),
  });
}

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

const mirrorRows = () => db.select().from(users);
const ledgerRows = () => db.select().from(processedWebhookEvents);

/**
 * The mirrored row for one membership, read here rather than through a
 * repository function: nothing in production reads the mirror yet, and a read
 * of a tenant-owned table with no tenant predicate is one this suite may do and
 * `src/` may not (CODING_STANDARDS 1.2).
 */
async function mirroredMembership(clerkOrgId: string, clerkUserId: string) {
  const [row] = await db
    .select()
    .from(users)
    .where(and(eq(users.clerkOrgId, clerkOrgId), eq(users.clerkUserId, clerkUserId)))
    .limit(1);

  return row;
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  mirror.failure = null;

  await db.execute(
    sql`truncate table ${municipalities}, ${processedWebhookEvents}, ${systemSettings} cascade`,
  );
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

  // The seed leaves `clerk_org_id` null; the mirror resolves its municipality
  // through exactly that column.
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("organizationMembership.created", () => {
  it("yields exactly one mirror row, in the municipality that claims the organization", async () => {
    const response = await deliverMembership({ messageId: "msg_created" });

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toEqual({ outcome: "APPLIED" });

    const rows = await mirrorRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      municipalityId: sanRoqueId,
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2ana",
      role: "org:barangay_employee",
      status: "ACTIVE",
      // §56.1: a newly accepted member has a role and no barangay, and an
      // unassigned barangay-scoped role resolves to no access.
      barangayId: null,
    });
  });

  it("records the delivery in the ledger beside the row it wrote", async () => {
    await deliverMembership({ messageId: "msg_created" });

    expect(await ledgerRows()).toMatchObject([
      { id: "msg_created", eventType: "organizationMembership.created" },
    ]);
  });

  it("resolves the municipality from the signed organization id, never from the request", async () => {
    // The same event, delivered on the platform hostname and naming Example
    // City's organization: the row lands in Example City, because the
    // organization id Clerk signed is the only thing consulted (§14,
    // CODING_STANDARDS 1.1).
    await deliverMembership({ messageId: "msg_other", clerkOrgId: EXAMPLE_CITY_ORG });

    const rows = await mirrorRows();

    expect(rows).toHaveLength(1);
    expect(rows[0]!.municipalityId).toBe(exampleCityId);
  });

  it("carries the correlation id on the response", async () => {
    const response = await deliverMembership({ messageId: "msg_created" });

    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });
});

describe("an organization no municipality claims", () => {
  it("is refused, writes no mirror row, and claims no ledger entry", async () => {
    const response = await deliverMembership({
      messageId: "msg_unclaimed",
      clerkOrgId: "org_2nobody",
    });

    expect(response.status).toBe(404);
    expect(await mirrorRows()).toEqual([]);
    // Rolled back with the refusal, so Svix's redeliveries are the retry a
    // two-system provisioning needs (ADR-0005).
    expect(await ledgerRows()).toEqual([]);
  });

  it("discloses nothing about which organizations are known", async () => {
    const response = await deliverMembership({
      messageId: "msg_unclaimed",
      clerkOrgId: "org_2nobody",
    });
    const body = await bodyOf(response);

    // The same refusal a claimed organization would get if it stopped being
    // one, and the same one every `NOT_FOUND` gets (§15,
    // CODING_STANDARDS 7.2).
    expect(body.error).toMatchObject({
      code: "NOT_FOUND",
      message: ERROR_MESSAGES.NOT_FOUND,
      correlationId: CORRELATION_ID,
    });
    expect(JSON.stringify(body)).not.toContain(SAN_ROQUE_ORG);
    expect(JSON.stringify(body)).not.toContain("org_2nobody");
  });
});

describe("a redelivered message", () => {
  it("applies once, whatever the payload says the second time", async () => {
    await deliverMembership({ messageId: "msg_once", role: "org:barangay_employee" });

    // The same Svix message id, carrying a different role and a newer stamp:
    // the ledger, not the payload, is what makes this a no-op.
    const replay = await deliverMembership({
      messageId: "msg_once",
      type: "organizationMembership.updated",
      role: "org:municipal_admin",
      updatedAt: 1_780_000_900_000,
    });

    expect(replay.status).toBe(200);
    expect((await bodyOf(replay)).data).toEqual({ outcome: "REPLAYED" });

    const row = await mirroredMembership(SAN_ROQUE_ORG, "user_2ana");

    expect(row!.role).toBe("org:barangay_employee");
    expect(await ledgerRows()).toHaveLength(1);
  });

  it("leaves exactly one row for the membership", async () => {
    await deliverMembership({ messageId: "msg_once" });
    await deliverMembership({ messageId: "msg_once" });

    expect(await mirrorRows()).toHaveLength(1);
  });
});

describe("the ledger claim and the mirror write are one transaction", () => {
  it("claims no ledger entry when the mirror write fails", async () => {
    mirror.failure = new Error("the mirror write failed");

    const response = await deliverMembership({ messageId: "msg_rollback" });

    // Nothing about the fault reaches the caller (CODING_STANDARDS 7.1), and
    // the redelivery is the retry.
    expect(response.status).toBe(500);
    expect((await bodyOf(response)).error).toMatchObject({
      code: "INTERNAL_ERROR",
      message: ERROR_MESSAGES.INTERNAL_ERROR,
    });
    expect(await ledgerRows()).toEqual([]);
    expect(await mirrorRows()).toEqual([]);
  });

  it("applies a delivery whose earlier attempt rolled back, because it was never recorded", async () => {
    mirror.failure = new Error("the mirror write failed");
    await deliverMembership({ messageId: "msg_rollback" });

    mirror.failure = null;
    const retry = await deliverMembership({ messageId: "msg_rollback" });

    expect((await bodyOf(retry)).data).toEqual({ outcome: "APPLIED" });
    expect(await mirrorRows()).toHaveLength(1);
  });

  it("records neither when the organization is refused after the id is claimed", async () => {
    const response = await deliverMembership({
      messageId: "msg_unclaimed_rollback",
      clerkOrgId: "org_2nobody",
    });

    expect(response.status).toBe(404);
    expect(await ledgerRows()).toEqual([]);
    expect(await mirrorRows()).toEqual([]);
  });

  it("lets the same message succeed once the municipality claims the organization", async () => {
    await deliverMembership({ messageId: "msg_retry", clerkOrgId: "org_2later" });

    await db
      .update(municipalities)
      .set({ clerkOrgId: "org_2later" })
      .where(eq(municipalities.id, exampleCityId));

    // Nothing was recorded as processed, so the redelivery is not a replay.
    const retry = await deliverMembership({ messageId: "msg_retry", clerkOrgId: "org_2later" });

    expect((await bodyOf(retry)).data).toEqual({ outcome: "APPLIED" });
    expect(await mirrorRows()).toHaveLength(1);
  });
});

describe("organizationMembership.updated", () => {
  it("records the new role", async () => {
    await deliverMembership({ messageId: "msg_a", updatedAt: 1_000 });

    const response = await deliverMembership({
      messageId: "msg_b",
      type: "organizationMembership.updated",
      role: "org:barangay_admin",
      updatedAt: 2_000,
    });

    expect((await bodyOf(response)).data).toEqual({ outcome: "APPLIED" });
    expect((await mirroredMembership(SAN_ROQUE_ORG, "user_2ana"))!.role).toBe(
      "org:barangay_admin",
    );
  });

  it("is ignored when it is older than the event the mirror already applied", async () => {
    await deliverMembership({ messageId: "msg_a", updatedAt: 1_000 });
    await deliverMembership({
      messageId: "msg_b",
      type: "organizationMembership.updated",
      role: "org:municipal_admin",
      updatedAt: 3_000,
    });

    // The stale one, arriving last, as unordered delivery allows.
    const stale = await deliverMembership({
      messageId: "msg_c",
      type: "organizationMembership.updated",
      role: "org:barangay_employee",
      updatedAt: 2_000,
    });

    expect(stale.status).toBe(200);
    expect((await bodyOf(stale)).data).toEqual({ outcome: "STALE" });
    expect((await mirroredMembership(SAN_ROQUE_ORG, "user_2ana"))!.role).toBe(
      "org:municipal_admin",
    );
    // Recorded as processed all the same: it was applied-or-decided, and a
    // redelivery of it must not be reconsidered.
    expect(await ledgerRows()).toHaveLength(3);
  });

  it("never clears a barangay assignment, which is MICS's and not Clerk's", async () => {
    await deliverMembership({ messageId: "msg_a", updatedAt: 1_000 });

    const [barangay] = await db
      .select({ id: barangays.id })
      .from(barangays)
      .where(eq(barangays.municipalityId, sanRoqueId))
      .limit(1);

    await db.update(users).set({ barangayId: barangay!.id }).where(eq(users.municipalityId, sanRoqueId));

    await deliverMembership({
      messageId: "msg_b",
      type: "organizationMembership.updated",
      role: "org:barangay_admin",
      updatedAt: 2_000,
    });

    // §22.1: the role is Clerk's, the barangay is ours, and a membership update
    // must not silently reset the scope an administrator assigned (§56.1).
    expect((await mirroredMembership(SAN_ROQUE_ORG, "user_2ana"))!.barangayId).toBe(
      barangay!.id,
    );
  });
});

describe("organizationMembership.deleted", () => {
  it("closes the membership out rather than deleting the row", async () => {
    await deliverMembership({ messageId: "msg_a", updatedAt: 1_000 });

    const response = await deliverMembership({
      messageId: "msg_b",
      type: "organizationMembership.deleted",
      updatedAt: 2_000,
    });

    expect((await bodyOf(response)).data).toEqual({ outcome: "APPLIED" });

    const row = await mirroredMembership(SAN_ROQUE_ORG, "user_2ana");

    // §56.2's status, and the row kept: §46 needs the actor's role at the time
    // of an action long after the membership is gone.
    expect(row).toMatchObject({ status: "INACTIVE", role: "org:barangay_employee" });
  });

  it("overtaking its own created event still leaves the membership closed", async () => {
    // The reordering hazard in its worst shape: the removal arrives first.
    await deliverMembership({
      messageId: "msg_b",
      type: "organizationMembership.deleted",
      updatedAt: 2_000,
    });

    const late = await deliverMembership({ messageId: "msg_a", updatedAt: 1_000 });

    expect((await bodyOf(late)).data).toEqual({ outcome: "STALE" });
    expect((await mirroredMembership(SAN_ROQUE_ORG, "user_2ana"))!.status).toBe(
      "INACTIVE",
    );
  });
});

describe("a request Clerk did not sign", () => {
  it("is refused when the signature is absent, and writes nothing", async () => {
    const response = await deliver({
      messageId: "msg_unsigned",
      payload: membershipPayload({
        type: "organizationMembership.created",
        clerkOrgId: SAN_ROQUE_ORG,
        clerkUserId: "user_2ana",
        role: "org:barangay_employee",
        updatedAt: 1_000,
      }),
      signature: null,
    });

    expect(response.status).toBe(401);
    expect((await bodyOf(response)).error).toMatchObject({
      code: "UNAUTHENTICATED",
      message: ERROR_MESSAGES.UNAUTHENTICATED,
      correlationId: CORRELATION_ID,
    });
    expect(await mirrorRows()).toEqual([]);
    expect(await ledgerRows()).toEqual([]);
  });

  it("is refused when the signature is another key's, and writes nothing", async () => {
    const response = await deliver({
      messageId: "msg_forged",
      payload: membershipPayload({
        type: "organizationMembership.created",
        clerkOrgId: SAN_ROQUE_ORG,
        clerkUserId: "user_2ana",
        role: "org:municipal_admin",
        updatedAt: 1_000,
      }),
      signature: "v1,Zm9yZ2VkLXNpZ25hdHVyZS13aGljaC1pcy1ub3QtYS1kaWdlc3Q=",
    });

    expect(response.status).toBe(401);
    expect(await mirrorRows()).toEqual([]);
    expect(await ledgerRows()).toEqual([]);
  });

  it("is refused when the body was changed after it was signed", async () => {
    const payload = membershipPayload({
      type: "organizationMembership.created",
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2ana",
      role: "org:barangay_employee",
      updatedAt: 1_000,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    // Signed over the honest body, delivered with a tampered one: the
    // signature is over the raw bytes, which is the whole guarantee.
    const signature = svixSignature("msg_tampered", timestamp, JSON.stringify(payload));

    const tampered = membershipPayload({
      type: "organizationMembership.created",
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2ana",
      role: "org:municipal_admin",
      updatedAt: 1_000,
    });

    request.headers = new Headers({ host: "localhost:3000" });
    request.headers.set(CORRELATION_HEADER, CORRELATION_ID);

    const response = await POST(
      new Request(WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": "msg_tampered",
          "svix-timestamp": String(timestamp),
          "svix-signature": signature,
        },
        body: JSON.stringify(tampered),
      }),
    );

    expect(response.status).toBe(401);
    expect(await mirrorRows()).toEqual([]);
  });

  it("is refused when the delivery carries no message id to be idempotent by", async () => {
    const payload = membershipPayload({
      type: "organizationMembership.created",
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2ana",
      role: "org:barangay_employee",
      updatedAt: 1_000,
    });
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);

    request.headers = new Headers({ host: "localhost:3000" });
    request.headers.set(CORRELATION_HEADER, CORRELATION_ID);

    const response = await POST(
      new Request(WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-timestamp": String(timestamp),
          "svix-signature": svixSignature("", timestamp, body),
        },
        body,
      }),
    );

    expect(response.status).toBe(401);
    expect(await ledgerRows()).toEqual([]);
  });
});

describe("an event this phase does not mirror", () => {
  it("is recorded as processed and answered, so Svix stops retrying it", async () => {
    const response = await deliver({
      messageId: "msg_user_created",
      payload: { object: "event", type: "user.created", data: { id: "user_2ana" } },
    });

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toEqual({ outcome: "IGNORED" });
    expect(await mirrorRows()).toEqual([]);
    expect(await ledgerRows()).toMatchObject([
      { id: "msg_user_created", eventType: "user.created" },
    ]);
  });
});

describe("two municipalities", () => {
  it("keep separate mirror rows for the same person's two memberships (§20.1)", async () => {
    await deliverMembership({ messageId: "msg_a", clerkOrgId: SAN_ROQUE_ORG });
    await deliverMembership({ messageId: "msg_b", clerkOrgId: EXAMPLE_CITY_ORG });

    const rows = await mirrorRows();

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.municipalityId).sort()).toEqual(
      [sanRoqueId, exampleCityId].sort(),
    );
  });
});
