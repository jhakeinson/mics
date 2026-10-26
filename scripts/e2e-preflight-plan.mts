import { z } from "zod";

/** Standalone operator input: no app secrets or application boot are needed. */
export type PreflightEnvironment = Partial<Record<string, string>>;
export type ActorKey = "administrator" | "barangayEmployee" | "barangayAdministrator";
export type TenantKey = "enabled" | "disabled";
export type PreflightPlan = {
  databaseUrl: string;
  actors: Record<ActorKey, string>;
  hostnames: Record<TenantKey, string>;
};
export type PreflightCheck = { ok: boolean; message: string };
export type PreflightReport = { ready: boolean; checks: PreflightCheck[] };
export type Tenant = {
  municipalityId: string;
  clerkOrgId: string | null;
  status: string;
  verified: boolean;
  active: boolean;
};
export type Mirror = {
  clerkOrgId: string;
  role: string;
  status: string;
  barangayId: string | null;
  barangayStatus: string | null;
};
export type PreflightDependencies = {
  clerkGet(path: string): Promise<unknown>;
  tenant(hostname: string): Promise<Tenant[]>;
  mirror(municipalityId: string, userId: string): Promise<Mirror[]>;
};

const actorVariables = {
  administrator: "E2E_CLERK_USER_EMAIL",
  barangayEmployee: "E2E_BARANGAY_CLERK_USER_EMAIL",
  barangayAdministrator: "E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL",
} as const;
const hostnameVariables = {
  enabled: "E2E_ENABLED_TENANT_HOSTNAME",
  disabled: "E2E_DISABLED_TENANT_HOSTNAME",
} as const;
const userId = z.string().regex(/^user_[A-Za-z0-9]+$/);
const userSchema = z.object({
  id: userId,
  banned: z.boolean(),
  locked: z.boolean(),
  public_metadata: z.object({ micsPlatformRole: z.unknown().optional() }),
});
const membershipSchema = z.object({
  organization: z.object({ id: z.string().regex(/^org_[A-Za-z0-9]+$/) }),
  role: z.string(),
});
const membershipPageSchema = z.object({
  data: z.array(membershipSchema),
  total_count: z.number().int().nonnegative(),
});

export function planPreflight(env: PreflightEnvironment):
  | { ok: true; plan: PreflightPlan }
  | { ok: false; checks: PreflightCheck[] } {
  const checks: PreflightCheck[] = [];
  const actors = { administrator: "", barangayEmployee: "", barangayAdministrator: "" };
  const hostnames = { enabled: "", disabled: "" };
  for (const key of Object.keys(actorVariables) as ActorKey[]) {
    const value = key === "administrator"
      ? env.E2E_CLERK_USER_EMAIL || env.E2E_CLERK_USER_ID
      : env[actorVariables[key]];
    if (!value || (!userId.safeParse(value).success && !z.email().safeParse(value).success)) {
      checks.push({ ok: false, message: `${actorVariables[key]}: supply a fixture email or Clerk user id.` });
    } else {
      actors[key] = value;
    }
  }
  for (const key of Object.keys(hostnameVariables) as TenantKey[]) {
    const value = env[hostnameVariables[key]];
    // Match the fixture's portless, normalized database key; never silently fix a typo.
    if (!value || value.length > 253 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(value)) {
      checks.push({ ok: false, message: `${hostnameVariables[key]}: supply a lowercase hostname without scheme or port.` });
    } else {
      hostnames[key] = value;
    }
  }
  if (hostnames.enabled && hostnames.enabled === hostnames.disabled) {
    checks.push({ ok: false, message: "Tenant hostnames must name two different municipalities." });
  }
  const databaseUrl = env.DATABASE_URL_UNPOOLED ?? "";
  try {
    const url = new URL(databaseUrl);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.hostname.includes("-pooler") || url.pathname.length < 2 || url.hash) throw new Error();
    // libpq overrides must not redirect the explicitly selected endpoint.
    if ([...url.searchParams.keys()].some((key) => !["sslmode", "channel_binding"].includes(key))) throw new Error();
  } catch {
    checks.push({ ok: false, message: "DATABASE_URL_UNPOOLED: supply a direct PostgreSQL URL (not a pooler)." });
  }
  return checks.length ? { ok: false, checks } : { ok: true, plan: { databaseUrl, actors, hostnames } };
}

/** Fresh on every invocation, including ids: no cached fixture identity is evidence. */
export async function inspectPreflight(plan: PreflightPlan, deps: PreflightDependencies): Promise<PreflightReport> {
  const checks: PreflightCheck[] = [];
  const check = (ok: boolean, message: string) => { checks.push({ ok, message }); return ok; };
  const tenants: Partial<Record<TenantKey, Tenant>> = {};
  for (const key of ["enabled", "disabled"] as const) {
    try {
      const found = await deps.tenant(plan.hostnames[key]);
      const tenant = found[0];
      if (check(found.length === 1 && tenant !== undefined && tenant.status === "ACTIVE" && tenant.verified && tenant.active && /^org_[A-Za-z0-9]+$/.test(tenant.clerkOrgId ?? ""), `${key} tenant: active verified hostname and linked organization required.`)) {
        tenants[key] = tenant;
      }
    } catch {
      check(false, `${key} tenant: database read failed; check direct connection and migrations.`);
    }
  }
  if (tenants.enabled && tenants.disabled) {
    check(tenants.enabled.municipalityId !== tenants.disabled.municipalityId && tenants.enabled.clerkOrgId !== tenants.disabled.clerkOrgId, "Tenant isolation: two distinct municipalities and organizations required.");
  }
  const resolvedIds: string[] = [];
  const barangayIds: string[] = [];
  for (const key of ["administrator", "barangayEmployee", "barangayAdministrator"] as const) {
    try {
      const actor = plan.actors[key];
      let raw: unknown;
      if (actor.startsWith("user_")) {
        raw = await deps.clerkGet(`/users/${encodeURIComponent(actor)}`);
      } else {
        const result = await deps.clerkGet(`/users?email_address=${encodeURIComponent(actor)}&limit=2`);
        const listed = z.union([z.array(userSchema), z.object({ data: z.array(userSchema) })]).parse(result);
        const users = Array.isArray(listed) ? listed : listed.data;
        if (!check(users.length === 1, `${key}: exactly one current Clerk dev user must match the configured actor.`)) continue;
        raw = users[0];
      }
      const user = userSchema.parse(raw);
      if (actor.startsWith("user_") && !check(user.id === actor, `${key}: Clerk dev lookup must match the configured id.`)) continue;
      resolvedIds.push(user.id);
      check(!user.banned && !user.locked, `${key}: current Clerk dev account must not be banned or locked.`);
      if (key === "administrator") {
        check(user.public_metadata.micsPlatformRole === "super_admin", "administrator: current public metadata must grant micsPlatformRole=super_admin.");
      }
      const memberships: z.infer<typeof membershipSchema>[] = [];
      let offset = 0;
      for (;;) {
        const page = membershipPageSchema.parse(await deps.clerkGet(`/users/${user.id}/organization_memberships?limit=100&offset=${offset}`));
        memberships.push(...page.data);
        offset += page.data.length;
        if (offset >= page.total_count) break;
        if (page.data.length === 0 || offset >= 10_000) throw new Error();
      }
      const role = key === "administrator" ? "org:municipal_admin" : key === "barangayEmployee" ? "org:barangay_employee" : "org:barangay_admin";
      for (const tenantKey of key === "administrator" ? ["enabled", "disabled"] as const : ["enabled"] as const) {
        const tenant = tenants[tenantKey];
        if (!tenant) continue;
        const matches = memberships.filter((membership) => membership.organization.id === tenant.clerkOrgId);
        check(matches.length === 1 && matches[0]?.role === role, `${key}/${tenantKey}: current Clerk membership must have ${role}.`);
        const mirrors = await deps.mirror(tenant.municipalityId, user.id);
        const mirror = mirrors[0];
        const valid = mirrors.length === 1 && mirror !== undefined && mirror.clerkOrgId === tenant.clerkOrgId && mirror.role === role && mirror.status === "ACTIVE";
        check(valid, `${key}/${tenantKey}: one ACTIVE mirror linked to the tenant organization with matching role required.`);
        if (key !== "administrator") {
          const scoped = valid && mirror.barangayId !== null && mirror.barangayStatus === "ACTIVE";
          check(scoped, `${key}/${tenantKey}: mirror must scope an ACTIVE barangay in the same municipality.`);
          if (scoped && mirror.barangayId) barangayIds.push(mirror.barangayId);
        }
      }
    } catch {
      // Never print provider stdout/stderr, user objects, connection URLs or thrown errors.
      check(false, `${key}: read failed or response invalid; verify Clerk dev CLI access and database prerequisites.`);
    }
  }
  check(new Set(resolvedIds).size === 3, "Actors: three distinct current Clerk dev accounts required.");
  check(barangayIds.length === 2 && barangayIds[0] === barangayIds[1], "Barangay actors: employee and administrator must share the same ACTIVE scope for resident history.");
  return { ready: checks.every((entry) => entry.ok), checks };
}

export function formatPreflight(report: PreflightReport): string {
  return [
    "E2E actor preflight (read-only; Clerk instance dev)",
    ...report.checks.map(({ ok, message }) => `${ok ? "PASS" : "FAIL"} ${message}`),
    report.ready ? "READY: actor prerequisites freshly verified; no Clerk or database changes made." : "REFUSED: prerequisites missing or unreadable; no browser run is proven and nothing was changed.",
    "This does not prove browser installation, migrations beyond these reads, bot protection, relay health, or application behavior. Keep the webhook relay running and run the browser journeys separately.",
  ].join("\n");
}
