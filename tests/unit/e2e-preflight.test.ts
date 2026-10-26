import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  formatPreflight,
  inspectPreflight,
  planPreflight,
  type Mirror,
  type PreflightDependencies,
  type PreflightEnvironment,
  type PreflightPlan,
  type Tenant,
} from "../../scripts/e2e-preflight-plan.mjs";

const environment: PreflightEnvironment = {
  E2E_CLERK_USER_EMAIL: "admin@example.test",
  E2E_BARANGAY_CLERK_USER_EMAIL: "employee@example.test",
  E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL: "barangayadmin@example.test",
  E2E_ENABLED_TENANT_HOSTNAME: "enabled.localhost",
  E2E_DISABLED_TENANT_HOSTNAME: "disabled.localhost",
  DATABASE_URL_UNPOOLED: "postgresql://operator:never-print@localhost:5434/mics_dev",
};
function plan(env = environment): PreflightPlan {
  const result = planPreflight(env);
  if (!result.ok) throw new Error("invalid test plan");
  return result.plan;
}
function fixtures() {
  const tenant = vi.fn<PreflightDependencies["tenant"]>(async (hostname) => [{
    municipalityId: hostname === "enabled.localhost" ? "enabled" : "disabled",
    clerkOrgId: hostname === "enabled.localhost" ? "org_enabled" : "org_disabled",
    status: "ACTIVE", verified: true, active: true,
  }]);
  const mirror = vi.fn<PreflightDependencies["mirror"]>(async (municipalityId, userId) => [{
    clerkOrgId: `org_${municipalityId}`,
    role: userId === "user_admin" ? "org:municipal_admin" : userId === "user_employee" ? "org:barangay_employee" : "org:barangay_admin",
    status: "ACTIVE", barangayId: userId === "user_admin" ? null : "same-barangay",
    barangayStatus: userId === "user_admin" ? null : "ACTIVE",
  }]);
  const clerkGet = vi.fn<PreflightDependencies["clerkGet"]>(async (path) => {
    if (path.includes("organization_memberships")) {
      const role = path.includes("user_admin/") ? "org:municipal_admin" : path.includes("user_employee/") ? "org:barangay_employee" : "org:barangay_admin";
      const data = (role === "org:municipal_admin" ? ["org_enabled", "org_disabled"] : ["org_enabled"]).map((id) => ({ organization: { id }, role }));
      return { data, total_count: data.length };
    }
    const id = path.includes("barangayadmin%40") ? "user_barangayadmin" : path.includes("employee%40") ? "user_employee" : "user_admin";
    const user = { id, banned: false, locked: false, public_metadata: { micsPlatformRole: "super_admin" } };
    return path.includes("?") ? [user] : user;
  });
  return { tenant, mirror, clerkGet };
}

async function refuse(deps: PreflightDependencies, expected: string) {
  const result = await inspectPreflight(plan(), deps);
  expect(result.ready).toBe(false);
  expect(result.checks).toContainEqual(expect.objectContaining({ ok: false, message: expect.stringContaining(expected) }));
}

describe("E2E preflight planning", () => {
  it("refuses empty input rather than treating skipped journeys as ready", () => {
    const result = planPreflight({});
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.checks).toHaveLength(6);
  });

  it.each(Object.keys(environment))("requires %s", (key) => {
    const result = planPreflight({ ...environment, [key]: "" });
    expect(result.ok).toBe(false);
  });

  it.each([
    { E2E_ENABLED_TENANT_HOSTNAME: "https://enabled.localhost" },
    { E2E_ENABLED_TENANT_HOSTNAME: "enabled.localhost:3000" },
    { E2E_ENABLED_TENANT_HOSTNAME: "ENABLED.localhost" },
    { E2E_DISABLED_TENANT_HOSTNAME: "enabled.localhost" },
    { DATABASE_URL_UNPOOLED: "postgresql://user:secret@ep-name-pooler.example.test/db" },
    { DATABASE_URL_UNPOOLED: "postgresql://user:secret@db.test/db?host=other.test" },
    { DATABASE_URL_UNPOOLED: "https://secret@example.test/db" },
    { E2E_CLERK_USER_EMAIL: "garbage" },
  ])("refuses malformed/ambiguous configuration without echoing input", (override) => {
    const result = planPreflight({ ...environment, ...override });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("honors email preference and legacy id fallback", () => {
    expect(plan({ ...environment, E2E_CLERK_USER_ID: "user_old" }).actors.administrator).toBe("admin@example.test");
    expect(plan({ ...environment, E2E_CLERK_USER_EMAIL: "", E2E_CLERK_USER_ID: "user_admin" }).actors.administrator).toBe("user_admin");
  });
});

describe("fresh E2E actor inspection with read dependencies only", () => {
  it("requires all three actors, both tenant memberships and four active mirrors", async () => {
    const deps = fixtures();
    const result = await inspectPreflight(plan(), deps);
    expect(result.ready).toBe(true);
    expect(deps.tenant).toHaveBeenCalledTimes(2);
    expect(deps.mirror).toHaveBeenCalledTimes(4);
    expect(deps.mirror).toHaveBeenCalledWith("disabled", "user_admin");
    expect(formatPreflight(result)).toContain("READY:");
  });

  it("freshly re-resolves actors on every run without a cached id", async () => {
    const deps = fixtures();
    await inspectPreflight(plan(), deps);
    await inspectPreflight(plan(), deps);
    expect(deps.clerkGet.mock.calls.filter(([path]) => path.startsWith("/users?"))).toHaveLength(6);
  });

  it("verifies even a configured user id against the live dev user endpoint", async () => {
    const deps = fixtures();
    const configured = plan({ ...environment, E2E_CLERK_USER_EMAIL: "user_admin" });
    expect((await inspectPreflight(configured, deps)).ready).toBe(true);
    expect(deps.clerkGet).toHaveBeenCalledWith("/users/user_admin");
    deps.clerkGet.mockRejectedValueOnce(new Error("stale id"));
    expect((await inspectPreflight(configured, deps)).ready).toBe(false);
  });

  it.each([[], [{ id: "user_one" }, { id: "user_two" }], { unexpected: "shape" }])("refuses missing, ambiguous or invalid Clerk users", async (response) => {
    const deps = fixtures();
    deps.clerkGet.mockResolvedValueOnce(response);
    expect((await inspectPreflight(plan(), deps)).ready).toBe(false);
  });

  it.each([
    { public_metadata: {} }, { public_metadata: { micsPlatformRole: "municipal_admin" } },
    { banned: true }, { locked: true },
  ])("refuses missing platform role and unusable accounts", async (override) => {
    const deps = fixtures();
    deps.clerkGet.mockResolvedValueOnce([{ id: "user_admin", banned: false, locked: false, public_metadata: { micsPlatformRole: "super_admin" }, ...override }]);
    expect((await inspectPreflight(plan(), deps)).ready).toBe(false);
  });

  it.each<Partial<Tenant>>([
    { clerkOrgId: null }, { status: "ARCHIVED" }, { verified: false }, { active: false },
  ])("refuses inactive, unverified or unlinked tenants", async (override) => {
    const deps = fixtures();
    deps.tenant.mockResolvedValueOnce([{ municipalityId: "enabled", clerkOrgId: "org_enabled", status: "ACTIVE", verified: true, active: true, ...override }]);
    await refuse(deps, "enabled tenant");
  });

  it("refuses hostnames mapping to the same municipality", async () => {
    const deps = fixtures();
    deps.tenant.mockResolvedValue([{ municipalityId: "same", clerkOrgId: "org_same", status: "ACTIVE", verified: true, active: true }]);
    await refuse(deps, "Tenant isolation");
  });

  it("refuses missing tenants and database read failures", async () => {
    const missing = fixtures();
    missing.tenant.mockResolvedValueOnce([]);
    await refuse(missing, "enabled tenant");
    const unavailable = fixtures();
    unavailable.tenant.mockRejectedValue(new Error("private database detail"));
    await refuse(unavailable, "database read failed");
  });

  it("refuses a wrong current Clerk role even when the mirror has the desired role", async () => {
    const deps = fixtures();
    const original = deps.clerkGet.getMockImplementation()!;
    deps.clerkGet.mockImplementation(async (path) => path.includes("user_employee/organization_memberships")
      ? { data: [{ organization: { id: "org_enabled" }, role: "org:municipal_admin" }], total_count: 1 }
      : original(path));
    await refuse(deps, "barangayEmployee/enabled: current Clerk membership");
  });

  it("refuses missing Clerk memberships even when mirrors look current", async () => {
    const deps = fixtures();
    const original = deps.clerkGet.getMockImplementation()!;
    deps.clerkGet.mockImplementation(async (path) => path.includes("organization_memberships") ? { data: [], total_count: 0 } : original(path));
    await refuse(deps, "current Clerk membership");
  });

  it("reads all membership pages rather than refusing a valid second-page tenant", async () => {
    const deps = fixtures();
    const original = deps.clerkGet.getMockImplementation()!;
    deps.clerkGet.mockImplementation(async (path) => {
      if (!path.includes("user_admin/organization_memberships")) return original(path);
      return { data: [{ organization: { id: path.endsWith("offset=0") ? "org_enabled" : "org_disabled" }, role: "org:municipal_admin" }], total_count: 2 };
    });
    expect((await inspectPreflight(plan(), deps)).ready).toBe(true);
    expect(deps.clerkGet).toHaveBeenCalledWith("/users/user_admin/organization_memberships?limit=100&offset=1");
  });

  it("refuses incomplete pagination instead of silently omitting memberships", async () => {
    const deps = fixtures();
    const original = deps.clerkGet.getMockImplementation()!;
    deps.clerkGet.mockImplementation(async (path) => path.includes("organization_memberships") ? { data: [], total_count: 1 } : original(path));
    await refuse(deps, "read failed or response invalid");
  });

  it.each<Partial<Mirror>>([
    { status: "INACTIVE" }, { role: "org:barangay_employee" }, { clerkOrgId: "org_stale" },
  ])("refuses stale, wrong-role and inactive administrator mirrors", async (override) => {
    const deps = fixtures();
    deps.mirror.mockResolvedValueOnce([{ clerkOrgId: "org_enabled", role: "org:municipal_admin", status: "ACTIVE", barangayId: null, barangayStatus: null, ...override }]);
    await refuse(deps, "ACTIVE mirror");
  });

  it("refuses absent or duplicate mirrors", async () => {
    for (const entries of [[], ["first", "second"]]) {
      const deps = fixtures();
      deps.mirror.mockResolvedValueOnce(entries.map(() => ({ clerkOrgId: "org_enabled", role: "org:municipal_admin", status: "ACTIVE", barangayId: null, barangayStatus: null })));
      await refuse(deps, "ACTIVE mirror");
    }
  });

  it.each<Partial<Mirror>>([{ barangayId: null }, { barangayStatus: null }, { barangayStatus: "INACTIVE" }])("refuses missing, foreign-tenant or inactive barangay scopes", async (override) => {
    const deps = fixtures();
    const original = deps.mirror.getMockImplementation()!;
    deps.mirror.mockImplementation(async (municipalityId, userId) => (await original(municipalityId, userId)).map((mirror) => userId === "user_employee" ? { ...mirror, ...override } : mirror));
    await refuse(deps, "mirror must scope an ACTIVE barangay");
  });

  it("refuses different barangays for employee and administrator", async () => {
    const deps = fixtures();
    const original = deps.mirror.getMockImplementation()!;
    deps.mirror.mockImplementation(async (municipalityId, userId) => (await original(municipalityId, userId)).map((mirror) => userId === "user_employee" ? { ...mirror, barangayId: "other" } : mirror));
    await refuse(deps, "share the same ACTIVE scope");
  });

  it("refuses reuse of an actor for multiple roles", async () => {
    const deps = fixtures();
    const configured = plan({ ...environment, E2E_BARANGAY_CLERK_USER_EMAIL: "admin@example.test" });
    const result = await inspectPreflight(configured, deps);
    expect(result.ready).toBe(false);
    expect(result.checks).toContainEqual({ ok: false, message: "Actors: three distinct current Clerk dev accounts required." });
  });

  it("never emits raw provider failures, actor emails, ids, secrets or resident data", async () => {
    const deps = fixtures();
    deps.clerkGet.mockRejectedValue(new Error("ticket=secret resident: Private Person admin@example.test"));
    deps.mirror.mockRejectedValue(new Error(environment.DATABASE_URL_UNPOOLED));
    const output = formatPreflight(await inspectPreflight(plan(), deps));
    expect(output).toContain("REFUSED:");
    for (const value of ["secret", "Private Person", "admin@example.test", "user_admin", "never-print"]) expect(output).not.toContain(value);
  });
});

it("keeps the executable adapter read-only, dev-only, scoped and token-free", () => {
  const source = readFileSync(new URL("../../scripts/e2e-preflight.mts", import.meta.url), "utf8");
  expect(source).toContain('["api", path, "--instance", "dev", "-X", "GET"]');
  expect(source).toContain("default_transaction_read_only=on");
  expect(source).toContain("REPEATABLE READ READ ONLY");
  expect(source).toContain("u.municipality_id = $1 AND u.clerk_user_id = $2");
  expect(source).toContain("b.municipality_id = u.municipality_id");
  expect(source).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\b|impersonate|CLERK_SECRET_KEY|FROM residents/);
});
