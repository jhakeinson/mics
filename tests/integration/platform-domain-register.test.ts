import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { municipalities, municipalityDomains, users } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #142, criteria 7 and 8 (PRD §12, §21.4, §57): the platform's domain
 * register lists every municipality's domains with their state, to a
 * `super_admin` and to nobody else.
 *
 * Against Postgres and through the route handler, because the refusal is the
 * route's: `/platform/domains` hides itself from an organization member as the
 * UX half (§63), and this is the half that holds without it
 * (CODING_STANDARDS 1.6).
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

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => clerk.session,
  clerkClient: async () => ({
    users: {
      getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
    },
  }),
}));

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_CUSTOM_DOMAIN, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { permissionsForRole } = await import("@/lib/authorization/role-matrix");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { GET: register } = await import("@/app/api/platform/domains/route");
const { mirrorMembership } = await import("../helpers/mirror");

type RegisterBody = {
  data?: Record<string, unknown>[];
  error?: { code: string };
};

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const PLATFORM_HOST = "localhost:3000";
const MUNICIPAL_ADMIN = "org:municipal_admin";

let sanRoqueId = "";

function beginRequest(host: string): void {
  request.scope = {};
  request.headers = new Headers({
    host,
    [CORRELATION_HEADER]: "3f2504e0-4f89-41d3-9a0c-0305e82c3342",
    "user-agent": "vitest",
  });
}

function asSuperAdmin(host = PLATFORM_HOST): void {
  beginRequest(host);
  clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
  clerk.session = {
    userId: "user_2super",
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
}

/**
 * San Roque's municipal administrator, holding every `org:domain:*` key the
 * matrix gives the role — which is exactly what must not reach this read.
 */
async function asMunicipalAdmin(options: { superAdmin?: boolean } = {}): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.publicMetadata = options.superAdmin
    ? { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE }
    : {};
  clerk.session = {
    userId: "user_2member",
    orgId: SAN_ROQUE_ORG,
    orgRole: MUNICIPAL_ADMIN,
    orgPermissions: [...permissionsForRole(MUNICIPAL_ADMIN)],
  };

  await mirrorMembership(db, {
    municipalityId: sanRoqueId,
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: "user_2member",
    role: MUNICIPAL_ADMIN,
    status: "ACTIVE",
  });
}

async function readRegister(): Promise<{ status: number; body: RegisterBody }> {
  const url = new URL(`http://${request.headers.get("host")}/api/platform/domains`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  const response = await register(new Request(url));

  return { status: response.status, body: (await response.json()) as RegisterBody };
}

beforeAll(() => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(sql`truncate table ${municipalities}, ${users} cascade`);
  await seed(db);

  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode));

  sanRoqueId = row!.id;

  await db
    .update(municipalities)
    .set({ clerkOrgId: SAN_ROQUE_ORG })
    .where(eq(municipalities.id, sanRoqueId));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
});

describe("a super_admin on the platform's hostname", () => {
  it("reads every municipality's domains, with their state and their municipality", async () => {
    asSuperAdmin();

    const { status, body } = await readRegister();

    expect(status).toBe(200);

    const rows = body.data!;
    const stored = await db.select().from(municipalityDomains);

    expect(rows).toHaveLength(stored.length);

    for (const demo of DEMO_MUNICIPALITIES) {
      expect(rows).toContainEqual(
        expect.objectContaining({
          hostname: demo.domain.hostname,
          municipalityName: demo.municipality.name,
          // Criterion 8: a platform subdomain says so, and is serving.
          domainType: "PLATFORM_SUBDOMAIN",
          status: "ACTIVE",
        }),
      );
    }

    expect(rows).toContainEqual(
      expect.objectContaining({
        hostname: DEMO_CUSTOM_DOMAIN.hostname,
        municipalityName: DEMO_MUNICIPALITIES[0]!.municipality.name,
        domainType: "CUSTOM_DOMAIN",
        status: "ACTIVE",
        isProviderRejection: false,
      }),
    );
  });

  it("carries the lifecycle reasons, and never a tenant's token", async () => {
    await db
      .update(municipalityDomains)
      .set({
        status: "VERIFICATION_ABANDONED",
        isVerified: false,
        isActive: false,
        verificationFailureReason: "NO_DNS_RECORD",
        verificationGivenUpAt: new Date("2026-10-20T00:00:00.000Z"),
      })
      .where(eq(municipalityDomains.hostname, DEMO_CUSTOM_DOMAIN.hostname));

    asSuperAdmin();

    const { body } = await readRegister();
    const custom = body.data!.find((row) => row.hostname === DEMO_CUSTOM_DOMAIN.hostname)!;

    expect(custom).toMatchObject({
      status: "VERIFICATION_ABANDONED",
      verificationFailureReason: "NO_DNS_RECORD",
      verificationGivenUpAt: "2026-10-20T00:00:00.000Z",
    });

    // The token is the tenant's secret to publish (CODING_STANDARDS 7.2).
    for (const row of body.data!) {
      expect(row).not.toHaveProperty("verificationToken");
    }

    expect(JSON.stringify(body)).not.toContain(DEMO_CUSTOM_DOMAIN.verificationToken);
  });
});

describe("an organization member", () => {
  it("is refused, holding every org:domain:* key", async () => {
    await asMunicipalAdmin();

    const { status, body } = await readRegister();

    expect(status).toBe(403);
    expect(body.error!.code).toBe("FORBIDDEN");
    expect(body.data).toBeUndefined();
  });

  it("is refused even as a super_admin, on a tenant's hostname (§21.4)", async () => {
    await asMunicipalAdmin({ superAdmin: true });

    const { status, body } = await readRegister();

    expect(status).toBe(403);
    expect(body.error!.code).toBe("FORBIDDEN");
  });
});
