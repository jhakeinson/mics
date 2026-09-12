import { resolvePlatformAccess } from "@/lib/auth/platform";
import { readIsSuperAdmin, resolveRequestContext } from "@/modules/auth";

/**
 * What §46's platform viewer asks of a caller, in the same pairing
 * `platformRoute` applies to the route behind it (PRD §21.1, §21.4, §63; #108).
 *
 * `resolvePlatformAccess` rather than a copy of the rule, so the screen cannot
 * offer a trail the endpoint would refuse nor withhold one it would serve — and
 * so that §21.4's tenant check cannot be forgotten here. A page that asked only
 * whether the actor is a `super_admin` would render the viewer for one who is
 * *also* a member of a municipality and is browsing on that municipality's
 * hostname, whose every read the endpoint then refuses `TENANT_SCOPED`.
 *
 * The UX half, and only that: the route refuses the same caller independently,
 * on its own read of the grant (CODING_STANDARDS 1.6). What hiding the page
 * prevents is an administrator being handed a trail they cannot load.
 *
 * `readIsSuperAdmin` is called on this render and its answer is not kept. §21.1
 * requires the grant verified server-side on every platform-scoped operation,
 * and a page is one; it is the same read `platformRoute` makes a moment later
 * for the API call this page issues.
 */

/**
 * Whether this caller may read the platform trail — `false` for everyone else,
 * with no second fact attached.
 *
 * One boolean rather than `FeatureFlagAdministrationAccess`'s object because
 * there is one grant to ask about: a trail is read or it is not, and §46 has no
 * write. Every refusal collapses into the same `false` on purpose — a
 * resolution that refused, an organization member on a tenant's hostname, and a
 * signed-in user with no platform grant all learn the same thing about the
 * platform's trail, which is the reading `PLATFORM_REFUSAL_CODE` already takes
 * for the route (§15, CODING_STANDARDS 7.2).
 */
export async function platformAuditViewerAccess(): Promise<boolean> {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED") {
    return false;
  }

  const { municipalityId, organizationId, clerkUserId } = resolution.context;

  return (
    resolvePlatformAccess({
      permission: "platform.audit.read",
      isSuperAdmin: await readIsSuperAdmin(clerkUserId),
      municipalityId,
      organizationId,
    }).kind === "GRANTED"
  );
}
