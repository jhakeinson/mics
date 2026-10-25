import { resolvePlatformAccess } from "@/lib/auth/platform";
import { readIsSuperAdmin, resolveRequestContext } from "@/modules/auth";

/**
 * Whether this caller may read the platform's domain register — `false` for
 * everyone else, with no second fact attached (#142, criterion 7).
 *
 * The same pairing `platformRoute` applies to `/api/platform/domains`, through
 * `resolvePlatformAccess` rather than a copy of the rule, so the screen cannot
 * offer a register the endpoint would refuse — in particular to a
 * `super_admin` who is *also* a municipality's member and is browsing on its
 * hostname, whose every read the endpoint refuses `TENANT_SCOPED`.
 *
 * The UX half only: the route refuses the same caller independently, on its
 * own read of the grant (CODING_STANDARDS 1.6). Every refusal collapses into
 * the one `false` for the reason `platformAuditViewerAccess` argues (§15,
 * CODING_STANDARDS 7.2).
 */
export async function domainRegisterAccess(): Promise<boolean> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED") {
    return false;
  }

  const { municipalityId, organizationId, clerkUserId } = resolution.context;

  return (
    resolvePlatformAccess({
      permission: "municipality.read",
      isSuperAdmin: await readIsSuperAdmin(clerkUserId),
      municipalityId,
      organizationId,
    }).kind === "GRANTED"
  );
}
