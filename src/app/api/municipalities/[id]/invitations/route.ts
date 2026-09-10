import { z } from "zod";

import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { platformInvitationLandingUrl } from "@/lib/tenant/origin";
import {
  invitePlatformUser,
  issueOrganizationInvitation,
  requireInvitableMunicipality,
} from "@/modules/users";
import { inviteUserInput } from "@/modules/users/contract";

import {
  invitationPayload,
  type InvitationPayload,
} from "@/app/api/users/invitations/payload";

/**
 * §21.4's invitation: a platform administrator brings somebody into a
 * municipality they name (PRD §56.1, §21.4, §46; #68).
 *
 * `municipality.user.invite`, declared here rather than checked inside the
 * handler, so the route's scope is readable at its definition
 * (CODING_STANDARDS 1.3, 1.6). `platformRoute` verifies it against
 * `super_admin` on this call, from Clerk, and refuses any request that carries
 * a tenant or an organization *before* the grant is even asked about — so
 * `org:user:invite`, however privileged its holder, cannot reach this surface.
 * §21.4's last sentence is enforced by that seam and not by anything below.
 *
 * The municipality is in the path, as `POST /api/municipalities/[id]/domains`
 * puts it, and it is a *target* rather than a tenant. The distinction is the
 * whole of §14 on a platform surface: this request is served on the platform's
 * own hostname and resolves to no tenant at all, so there is no hostname
 * authority for an id to contradict. What makes the id safe is that it is
 * resolved to a real, unarchived, organization-backed, hostname-bearing
 * municipality before anything is sent — an id is not an authorization (§63,
 * CODING_STANDARDS 1.6).
 *
 * `POST /api/users/invitations` is untouched by this and gains no platform
 * branch. It still takes its municipality from the hostname and from nowhere
 * else, which is the half of §14 that is permanent
 * (CODING_STANDARDS 1.1).
 *
 * The body is `inviteUserInput` — the same contract §56's form parses — because
 * the two surfaces ask for the same three things. It has no field for a
 * municipality and gains none: naming one in the body *and* the path would be
 * two authorities for one fact.
 *
 * `201`, and `transactionalDb()` rather than the pooled client: the pending row
 * and its audit row commit together, which the `neon-http` driver cannot do at
 * all (§84, CODING_STANDARDS 4.2, 4.3).
 *
 * No cache revalidation. This writes no tenant row a cached read is stale
 * about, and the invitee's mirror row arrives later through the webhook, on its
 * own path (§16.3).
 */
const idSchema = z.uuid();

export const POST = platformRoute(
  "municipality.user.invite",
  async (
    context,
    request,
    routeContext: RouteContext<"/api/municipalities/[id]/invitations">,
  ) => {
    // Parsed as a UUID before it reaches a query, or an unparseable value would
    // be a driver error and a 500 rather than the contract's answer
    // (CODING_STANDARDS 2.1).
    const municipalityId = idSchema.parse((await routeContext.params).id);

    // Both parses before Clerk is reached, so a malformed body or an
    // uninvitable municipality is refused with nothing sent and nobody invited
    // (CODING_STANDARDS 2.4).
    const { barangayId, ...input } = inviteUserInput.parse(await readJsonBody(request));
    const db = transactionalDb();
    const target = await requireInvitableMunicipality(context, db, municipalityId);

    const invitation = await invitePlatformUser(
      context,
      db,
      issueOrganizationInvitation,
      target,
      {
        ...input,
        // The named municipality's own `/sign-up`, built from the hostname its
        // `municipality_domains` row vouched for and never from anything the
        // request claimed (CODING_STANDARDS 1.1, 2.3). The platform variant,
        // because this request arrived on the platform's hostname and
        // `tenantOrigin`'s match would therefore always fail — which would
        // reproduce #65's dead link on every platform-issued invitation.
        landingUrl: platformInvitationLandingUrl(target.hostname, request.headers),
      },
      // Separate from the Clerk request, because the barangay never goes to
      // Clerk: §22.1 is that Clerk carries the role and MICS carries the scope.
      { barangayId },
    );

    return apiSuccess<InvitationPayload>(invitationPayload(invitation), { status: 201 });
  },
);
