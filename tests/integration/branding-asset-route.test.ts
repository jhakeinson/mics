import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  municipalities,
  municipalityBranding,
  systemSettings,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #41 (PRD §17, §19, §21.3, §46, §62; stories 2, 3, 17): uploading a
 * municipality's seal and tab icon.
 *
 * The route runs for real against the local Postgres — the §62 pipeline, the
 * `org:branding:update` check, the tenant predicate, the transaction the audit
 * row shares with its mutation (§84) and the error contract (§85) are all the
 * production ones. Two things are faked, and only two: Clerk, because there is
 * no Clerk instance here, and `@vercel/blob`, because a test must not upload
 * to real storage (CODING_STANDARDS 8.3). The rule about what may be uploaded
 * is not faked — that is the point of the suite.
 *
 * Every refusal is asserted alongside the state it must have left behind: an
 * approval-only test proves nothing about authorization
 * (CODING_STANDARDS 8.2), and story 17's promise is that the previously
 * published asset survives a rejected upload.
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

const cache = vi.hoisted(() => ({ revalidated: [] as string[] }));

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string) => {
    cache.revalidated.push(tag);
  },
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

/**
 * Blob storage, recorded rather than reached.
 *
 * The pathname and the content type it is called with are assertions in their
 * own right: the tenant's id in the path is what keeps one municipality's
 * uploads out of another's prefix, and the content type is the sniffed one
 * rather than the client's claim.
 */
const blob = vi.hoisted(() => ({
  calls: [] as { pathname: string; contentType: unknown; token: unknown; bytes: number }[],
  failure: null as Error | null,
}));

vi.mock("@vercel/blob", () => ({
  put: async (pathname: string, body: Blob, options: Record<string, unknown>) => {
    if (blob.failure !== null) {
      throw blob.failure;
    }

    blob.calls.push({
      pathname,
      contentType: options.contentType,
      token: options.token,
      bytes: body.size,
    });

    return { url: `https://blob.example/${pathname}` };
  },
}));

const audit = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();

  return {
    ...actual,
    writeAuditLog: async (...args: Parameters<typeof actual.writeAuditLog>) => {
      if (audit.failure !== null) {
        throw audit.failure;
      }

      return actual.writeAuditLog(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { POST } = await import("@/app/api/branding/assets/route");
const { PATCH } = await import("@/app/api/branding/route");
const { BRANDING_ASSET_SPECS } = await import("@/modules/branding/asset");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";

const BRANDING_READER = ["org:branding:read"];
const BRANDING_EDITOR = ["org:branding:read", "org:branding:update"];

let sanRoqueId = "";
let exampleCityId = "";

type ApiBody = {
  data?: { kind: string; url: string };
  error?: { code: string; message: string; correlationId: string };
};

/** A real PNG header followed by filler, so the sniff sees what it must. */
function pngBytes(size = 64): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(size));

  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  return bytes;
}

function pngFile(size = 64, name = "seal.png"): File {
  return new File([pngBytes(size)], name, { type: "image/png" });
}

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/branding/assets`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signInAt(
  host: string,
  orgId: string,
  orgPermissions: string[],
  orgRole = "org:municipal_admin",
): Promise<void> {
  beginRequest(host);
  clerk.session = { userId: "user_2admin", orgId, orgRole, orgPermissions };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, {
    municipalityId: orgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
    clerkOrgId: orgId,
    clerkUserId: "user_2admin",
    role: orgRole,
  });
}

async function signInAtSanRoque(
  orgPermissions: string[],
  orgRole = "org:municipal_admin",
): Promise<void> {
  await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, orgPermissions, orgRole);
}

/** The upload as it arrives: multipart, with the two parts the route reads. */
function upload(parts: { kind?: string; file?: File | string } = {}): Promise<Response> {
  const form = new FormData();

  if (parts.kind !== undefined) {
    form.set("kind", parts.kind);
  }

  if (parts.file !== undefined) {
    form.set("file", parts.file);
  }

  return POST(
    new Request(`http://${request.headers.get("host")}/api/branding/assets`, {
      method: "POST",
      body: form,
    }),
  );
}

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

const brandingRow = async (municipalityId: string) => {
  const [row] = await db
    .select()
    .from(municipalityBranding)
    .where(eq(municipalityBranding.municipalityId, municipalityId));

  return row;
};

const auditRowsFor = (municipalityId: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.municipalityId, municipalityId))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/** The seal the tenant already has, which a refused upload must not disturb. */
const PUBLISHED_LOGO = "https://blob.example/branding/published/logo.png";

beforeAll(async () => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  audit.failure = null;
  blob.calls = [];
  blob.failure = null;
  cache.revalidated = [];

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

  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db
    .update(municipalityBranding)
    .set({ logoUrl: PUBLISHED_LOGO })
    .where(eq(municipalityBranding.municipalityId, sanRoqueId));
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("publishing an asset", () => {
  it("stores the uploaded logo and puts the URL storage returned on the branding row", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ kind: "logo", file: pngFile() });
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(blob.calls).toHaveLength(1);
    expect(body.data?.url).toBe(`https://blob.example/${blob.calls[0]!.pathname}`);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ logoUrl: body.data!.url });
  });

  it("publishes a favicon to the favicon column and leaves the logo alone", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ kind: "favicon", file: pngFile() });

    expect(response.status).toBe(200);
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      faviconUrl: (await bodyOf(response)).data!.url,
      logoUrl: PUBLISHED_LOGO,
    });
  });

  it("files the object under the hostname's tenant and under nobody else", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await upload({ kind: "logo", file: pngFile() });

    expect(blob.calls[0]!.pathname).toMatch(
      new RegExp(`^branding/${sanRoqueId}/logo-[0-9a-f-]+\\.png$`),
    );
  });

  it("serves the asset as the type the bytes are, not the type the client declared", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await upload({
      kind: "logo",
      file: new File([pngBytes()], "seal.jpg", { type: "image/jpeg" }),
    });

    expect(blob.calls[0]!.contentType).toBe("image/png");
    expect(blob.calls[0]!.pathname).toMatch(/\.png$/);
  });

  /**
   * Browsers do not agree on how to spell an icon, and a genuine favicon must
   * not be refused over which spelling the operating system handed over.
   */
  it("publishes an icon declared under its Microsoft media type", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const bytes = new Uint8Array(new ArrayBuffer(64));

    bytes.set([0x00, 0x00, 0x01, 0x00]);

    const response = await upload({
      kind: "favicon",
      file: new File([bytes], "icon.ico", { type: "image/vnd.microsoft.icon" }),
    });

    expect(response.status).toBe(200);
    expect(blob.calls[0]!.contentType).toBe("image/x-icon");
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      faviconUrl: (await bodyOf(response)).data!.url,
    });
  });

  it("gives every save a fresh object, so a replaced seal is not served from cache", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await upload({ kind: "logo", file: pngFile() });
    await signInAtSanRoque(BRANDING_EDITOR);
    await upload({ kind: "logo", file: pngFile() });

    expect(blob.calls[0]!.pathname).not.toBe(blob.calls[1]!.pathname);
  });

  it("writes the branding row and its audit row in one transaction (§84)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ kind: "logo", file: pngFile() });
    const events = await auditRowsFor(sanRoqueId);

    expect(events.map((event) => event.action)).toEqual(["branding.updated"]);
    expect(events.at(-1)).toMatchObject({
      entityType: "branding",
      municipalityId: sanRoqueId,
      actorRole: "org:municipal_admin",
      correlationId: CORRELATION_ID,
    });
    expect(events.at(-1)!.previousValues).toEqual({ logoUrl: PUBLISHED_LOGO });
    expect(events.at(-1)!.newValues).toEqual({ logoUrl: (await bodyOf(response)).data!.url });
  });

  it("rolls the URL back when the audit row cannot be written (§84)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);
    audit.failure = new Error("the audit row could not be written");

    const response = await upload({ kind: "logo", file: pngFile() });

    expect(response.status).toBe(500);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ logoUrl: PUBLISHED_LOGO });
  });

  it("invalidates the tenant's cached reads once the upload has committed", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await upload({ kind: "logo", file: pngFile() });

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });
});

describe("refusing an upload", () => {
  /** Story 17's promise: the seal on every page survives a rejected upload. */
  const expectNothingPublished = async () => {
    expect(blob.calls).toEqual([]);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ logoUrl: PUBLISHED_LOGO });
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
    expect(cache.revalidated).toEqual([]);
  };

  it("refuses a wrong-typed file", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({
      kind: "logo",
      file: new File(["<svg xmlns='http://www.w3.org/2000/svg'/>"], "seal.svg", {
        type: "image/svg+xml",
      }),
    });

    expect(response.status).toBe(422);
    expect((await bodyOf(response)).error?.code).toBe("VALIDATION_FAILED");
    await expectNothingPublished();
  });

  it("refuses an oversized file", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({
      kind: "logo",
      file: pngFile(BRANDING_ASSET_SPECS.logo.maximumBytes + 1),
    });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("holds a favicon to the favicon limit, not the logo's", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    // Comfortably a valid logo, and comfortably too big for a tab icon.
    const size = BRANDING_ASSET_SPECS.favicon.maximumBytes + 1;

    expect(size).toBeLessThan(BRANDING_ASSET_SPECS.logo.maximumBytes);

    const response = await upload({ kind: "favicon", file: pngFile(size) });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  /**
   * The declared type is the client's word for it, so it cannot be the gate
   * (CODING_STANDARDS 1.6): an SVG announced as a PNG is refused on its bytes.
   */
  it("refuses a document disguised as an image", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({
      kind: "logo",
      file: new File(["<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"], "seal.png", {
        type: "image/png",
      }),
    });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses an empty file", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({
      kind: "logo",
      file: new File([], "seal.png", { type: "image/png" }),
    });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses an upload naming no asset kind", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ file: pngFile() });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses a kind that is not one of ours", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ kind: "headerBackground", file: pngFile() });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses a file part that is text rather than a file", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await upload({ kind: "logo", file: "https://evil.example/seal.png" });

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses a body that is not multipart at all", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await POST(
      new Request(`http://${SAN_ROQUE_HOST}/api/branding/assets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "logo", url: "https://evil.example/seal.png" }),
      }),
    );

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

  it("refuses a body whose announced length is beyond any asset's limit", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await POST(
      new Request(`http://${SAN_ROQUE_HOST}/api/branding/assets`, {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=x",
          "content-length": String(BRANDING_ASSET_SPECS.logo.maximumBytes * 100),
        },
        body: pngBytes().buffer,
      }),
    );

    expect(response.status).toBe(422);
    await expectNothingPublished();
  });

});

describe("who may upload", () => {
  it("refuses an actor holding only org:branding:read", async () => {
    await signInAtSanRoque(BRANDING_READER);

    const response = await upload({ kind: "logo", file: pngFile() });

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
    expect(blob.calls).toEqual([]);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ logoUrl: PUBLISHED_LOGO });
  });

  it("refuses a signed-out caller", async () => {
    beginRequest(SAN_ROQUE_HOST);

    const response = await upload({ kind: "logo", file: pngFile() });

    expect(response.status).toBe(401);
    expect(blob.calls).toEqual([]);
  });

  /**
   * A barangay-scoped actor reaches no municipality-wide row
   * (CODING_STANDARDS 1.3, 1.4), branding included.
   */
  it("refuses a barangay-scoped actor", async () => {
    await signInAtSanRoque(BRANDING_EDITOR, "org:barangay_admin");

    const response = await upload({ kind: "logo", file: pngFile() });

    expect(response.status).toBe(403);
    expect(blob.calls).toEqual([]);
  });

  /**
   * The tenant is the hostname's and nothing in the request can name another
   * (§14, §80, CODING_STANDARDS 1.1): an administrator of San Roque who signs
   * in on Example City's hostname reaches neither municipality's branding.
   */
  it("never writes another municipality's branding from another hostname", async () => {
    await signInAt(EXAMPLE_CITY_HOST, SAN_ROQUE_ORG, BRANDING_EDITOR);

    const response = await upload({ kind: "logo", file: pngFile() });

    expect(response.status).toBe(404);
    expect(blob.calls).toEqual([]);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ logoUrl: PUBLISHED_LOGO });
    expect(await brandingRow(exampleCityId)).not.toMatchObject({ logoUrl: PUBLISHED_LOGO });
  });
});

describe("the URL cannot be typed instead of uploaded", () => {
  /**
   * The ticket's third acceptance criterion, pinned at the surface an
   * administrator could reach: `PATCH /api/branding` parses a contract with no
   * asset field, and zod strips what the schema does not name — so a URL sent
   * there is not a change, it is nothing.
   */
  it("ignores a logoUrl sent to the branding patch", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await PATCH(
      new Request(`http://${SAN_ROQUE_HOST}/api/branding`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          appName: "San Roque Portal",
          logoUrl: "https://evil.example/seal.png",
          faviconUrl: "https://evil.example/icon.png",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      appName: "San Roque Portal",
      logoUrl: PUBLISHED_LOGO,
    });
  });
});
