declare global {
  interface ImportMeta {
    glob<T>(pattern: string): Record<string, () => Promise<T>>;
  }
}

/**
 * Issue #13's assembled surface inventory. The six literal columns are municipal
 * admin, municipal employee, assigned barangay admin/employee, and unassigned
 * barangay admin/employee. They do NOT come from the permission implementation.
 *
 * 422 means authorization passed and the deliberately empty mutation payload was
 * refused by validation; 404 means authorization passed and the absent fixture id
 * was not found. These probes supplement, not replace, successful mutation tests
 * in authorization-matrix and each module's integration suite (§78).
 */
export const SECURITY_ROUTE_MATRIX = [
  ["GET /api/audit-logs", [200, 200, 200, 403, 403, 403]],
  ["GET /api/audit-logs/[id]", [404, 404, 404, 403, 403, 403]],
  ["GET /api/audit-logs/export", [200, 200, 403, 403, 403, 403]],
  ["GET /api/barangays", [200, 403, 403, 403, 403, 403]],
  ["POST /api/barangays", [422, 403, 403, 403, 403, 403]],
  ["PATCH /api/barangays/[id]", [422, 403, 403, 403, 403, 403]],
  ["PUT /api/barangays/[id]/status", [422, 403, 403, 403, 403, 403]],
  ["GET /api/branding", [200, 403, 403, 403, 403, 403]],
  ["PATCH /api/branding", [422, 403, 403, 403, 403, 403]],
  ["POST /api/branding/assets", [422, 403, 403, 403, 403, 403]],
  ["GET /api/diagnostics", [200, 200, 200, 200, 200, 200]],
  ["GET /api/domains", [200, 403, 403, 403, 403, 403]],
  ["POST /api/domains", [422, 403, 403, 403, 403, 403]],
  ["DELETE /api/domains/[id]", [404, 403, 403, 403, 403, 403]],
  ["POST /api/domains/[id]/primary", [404, 403, 403, 403, 403, 403]],
  ["POST /api/domains/[id]/verify", [404, 403, 403, 403, 403, 403]],
  ["GET /api/duplicates", [200, 200, 200, 200, 403, 403]],
  ["GET /api/duplicates/merges", [200, 403, 200, 403, 403, 403]],
  ["POST /api/duplicates/[id]/decision", [422, 403, 422, 422, 403, 403]],
  ["GET /api/duplicates/[id]/merge", [404, 403, 404, 403, 403, 403]],
  ["POST /api/duplicates/[id]/merge", [422, 403, 422, 403, 403, 403]],
  ["GET /api/feature-flags", [200, 200, 200, 200, 200, 200]],
  ["GET /api/feature-flags/settings", [200, 403, 403, 403, 403, 403]],
  ["PUT /api/feature-flags/settings/[key]", [422, 403, 403, 403, 403, 403]],
  ["GET /api/residents", [200, 200, 200, 200, 403, 403]],
  ["POST /api/residents", [403, 403, 422, 422, 403, 403]],
  ["GET /api/residents/[id]", [404, 404, 404, 404, 403, 403]],
  ["PATCH /api/residents/[id]", [422, 403, 422, 422, 403, 403]],
  ["POST /api/residents/[id]/archive", [422, 403, 422, 403, 403, 403]],
  ["POST /api/residents/[id]/restore", [404, 403, 404, 403, 403, 403]],
  ["GET /api/residents/[id]/history", [404, 404, 404, 403, 403, 403]],
  ["GET /api/residents/export", [200, 200, 403, 403, 403, 403]],
  ["GET /api/settings/thresholds", [200, 200, 403, 403, 403, 403]],
  ["PUT /api/settings/thresholds", [422, 403, 403, 403, 403, 403]],
  ["GET /api/settings/duplicate-scoring", [200, 200, 403, 403, 403, 403]],
  ["PUT /api/settings/duplicate-scoring", [422, 403, 403, 403, 403, 403]],
  ["GET /api/users", [200, 403, 200, 403, 403, 403]],
  ["POST /api/users/invitations", [422, 403, 403, 403, 403, 403]],
  ["PATCH /api/users/[id]", [422, 403, 403, 403, 403, 403]],
  ["PUT /api/users/[id]/status", [422, 403, 403, 403, 403, 403]],
  ...[
    "active-barangays", "age-groups", "archived-residents", "new-registrations",
    "potential-duplicates", "recently-updated", "residents-by-barangay",
    "residents-by-civil-status", "residents-by-sex", "total-residents",
  ].map((name) => [`GET /api/dashboard/${name}`, [200, 200, 200, 200, 403, 403]] as const),
  ["GET /api/dashboard/residents-by-purok", [403, 403, 200, 200, 403, 403]],
  ...[
    "data-quality-issues", "minors-by-barangay", "potential-duplicates",
    "recently-modified", "recently-registered", "residents-by-age-group",
    "residents-by-barangay", "residents-by-civil-status", "residents-by-sex",
    "senior-citizens-by-barangay",
  ].map((name) => [`GET /api/reports/${name}`, [200, 200, 200, 200, 403, 403]] as const),
  ...[
    "GET /api/municipalities", "POST /api/municipalities",
    "PATCH /api/municipalities/[id]", "POST /api/municipalities/[id]/archive",
    "GET /api/municipalities/[id]/barangays", "POST /api/municipalities/[id]/domains",
    "POST /api/municipalities/[id]/invitations", "POST /api/municipalities/[id]/retry",
    "GET /api/platform/audit", "GET /api/platform/domains",
    "GET /api/platform/feature-flags", "GET /api/platform/feature-flags/[key]",
    "PUT /api/platform/feature-flags/[key]",
    "PUT /api/platform/feature-flags/[key]/municipalities/[municipalityId]",
  ].map((name) => [name, [403, 403, 403, 403, 403, 403]] as const),
] as const;

export type SecurityRoute = {
  name: string;
  method: string;
  path: string;
  expected: readonly number[];
  call: (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
};

const modules = import.meta.glob<Record<string, unknown>>("../../src/app/api/**/route.ts");
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** Runtime exports, not a source regex: adding any handler must add its matrix row. */
export async function assembledSecurityRoutes(): Promise<SecurityRoute[]> {
  const routes: SecurityRoute[] = [];
  for (const [file, load] of Object.entries(modules)) {
    const path = file.replace("../../src/app", "").replace("/route.ts", "");
    for (const [method, handler] of Object.entries(await load())) {
      if (!METHODS.has(method) || typeof handler !== "function") continue;
      // These two have different authorities, pinned and tested separately.
      if (path === "/api/webhooks/clerk" || path === "/api/cron/domains/recheck") continue;
      const name = `${method} ${path}`;
      const declared = SECURITY_ROUTE_MATRIX.find(([key]) => key === name);
      routes.push({
        name, method, path, expected: declared?.[1] ?? [],
        call: handler as SecurityRoute["call"],
      });
    }
  }
  return routes;
}
