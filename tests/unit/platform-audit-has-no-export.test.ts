import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { requireAuditExporter } from "@/app/api/audit-logs/authorize";
import type { RequestContext } from "@/lib/auth/request-context";
import { AppError } from "@/lib/errors/app-error";

/**
 * **§21.4's platform trail is not exportable, and nothing here quietly becomes
 * a way to export it** (PRD §21.4, §46, §54, §64; ticket 133).
 *
 * The ticket's fifth criterion, and the reason it is a criterion rather than a
 * detail: a file spanning every municipality is a different category of data
 * release from a file of one municipality's own trail. It is not smaller or
 * larger — it is a release nobody has argued for, and arriving as a side
 * effect of the tenant's export is exactly how it would arrive. If it is
 * wanted it is its own issue, with its own argument about who may take one.
 *
 * Three things keep it absent and each is asserted below, because each fails
 * differently:
 *
 * 1. **There is no route.** A handler under `src/app/api/platform/audit` is the
 *    only thing that could answer a file; the scan names the routes that exist.
 * 2. **There is no control.** The platform viewer offers no *Export CSV*, so
 *    nobody is invited to look for the address.
 * 3. **The tenant's exporter cannot serve one.** `requireAuditExporter` begins
 *    with `requireTenant`, so a platform request — which names no municipality
 *    (§21.4) — is refused before any permission is consulted. That is the one
 *    of the three a future change is most likely to weaken, and it is the one
 *    that would matter most.
 *
 * A source scan for the first two, like `tests/unit/audit-append-only-contract.test.ts`
 * and `tests/unit/client-server-boundary.test.ts`: what is being asserted is
 * the *absence* of a surface, which nothing else can see.
 */

const SOURCE_ROOT = process.cwd();

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) return filesUnder(path);

    return entry.isFile() ? [relative(SOURCE_ROOT, path)] : [];
  });
}

const PLATFORM_API = "src/app/api/platform/audit";
const PLATFORM_PAGE = "src/app/platform/audit";

describe("§21.4's trail has no export surface", () => {
  it("has the platform trail's own files to look at", () => {
    // A scan over a directory that has been moved would make everything below
    // vacuously true.
    expect(statSync(join(SOURCE_ROOT, PLATFORM_API)).isDirectory()).toBe(true);
    expect(statSync(join(SOURCE_ROOT, PLATFORM_PAGE)).isDirectory()).toBe(true);
  });

  it("answers one route, and it is the viewer's read", () => {
    // Listed rather than pattern-matched: a route added here fails this until
    // somebody looks at it and says what it serves.
    expect(filesUnder(join(SOURCE_ROOT, PLATFORM_API)).sort()).toEqual([
      `${PLATFORM_API}/payload.ts`,
      `${PLATFORM_API}/route.ts`,
      `${PLATFORM_API}/subject.ts`,
    ]);
  });

  it("offers no export control on the platform viewer", () => {
    const source = filesUnder(join(SOURCE_ROOT, PLATFORM_PAGE))
      .map((path) => readFileSync(join(SOURCE_ROOT, path), "utf8"))
      .join("\n");

    expect(source).not.toContain("Export CSV");
    expect(source).not.toContain("AuditTrailExportLink");
    // Nor the address of the tenant's export, which a platform administrator
    // signed in on a municipality's hostname would be served their *own*
    // municipality-scoped refusal from anyway — there is simply no link.
    expect(source).not.toContain("/api/audit-logs/export");
  });

  it("exports the tenant's rows and never the platform read's", () => {
    const exportSource = filesUnder(join(SOURCE_ROOT, "src/app/api/audit-logs/export"))
      .map((path) => readFileSync(join(SOURCE_ROOT, path), "utf8"))
      .join("\n");

    // `listPlatformAuditLogs` and `listPlatformAuditActors` are the reads that
    // belong to no municipality (ticket 108). The export composes the tenant
    // reads, whose predicate begins with the tenant (§61,
    // CODING_STANDARDS 1.2).
    expect(exportSource).not.toContain("listPlatformAuditLogs");
    expect(exportSource).not.toContain("listPlatformAuditActors");
    expect(exportSource).not.toContain("resolvePlatformAuditSubjects");
  });
});

describe("the exporter refuses a request that names no municipality", () => {
  function contextOf(overrides: Partial<RequestContext> = {}): RequestContext {
    return {
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      clerkUserId: "user_2admin",
      organizationId: "org_2sanroque",
      actorId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      actorRole: "org:municipal_admin",
      permissions: ["org:audit:read", "org:report:export"],
      scope: { kind: "MUNICIPALITY" },
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
      ...overrides,
    };
  }

  /** The code an `AppError` thrown by the authorizer carries, or the grant. */
  function refusalCode(context: RequestContext): string {
    try {
      requireAuditExporter(context);
    } catch (error) {
      if (error instanceof AppError) return error.code;

      throw error;
    }

    return "GRANTED";
  }

  it("refuses the platform's own hostname (§20.2, CODING_STANDARDS 1.1)", () => {
    // §21.4 keeps a platform context free of organization permissions and of a
    // scope; this refuses before either is consulted, so there is no shape of
    // platform request that reaches the trail's rows through this function.
    expect(refusalCode(contextOf({ municipalityId: null, permissions: [], scope: null }))).toBe(
      "NOT_FOUND",
    );
  });

  it("grants a tenant reader holding both §21.3 grants, so the refusal is not blanket", () => {
    // The control on the case above: if this failed too, the assertion there
    // would be proving nothing about the platform in particular.
    expect(refusalCode(contextOf())).toBe("GRANTED");
  });
});
