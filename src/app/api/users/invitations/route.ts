import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { sessionRefusalError } from "@/lib/auth/refusal";
import { invitationLandingUrl } from "@/lib/tenant/origin";
import { currentTenant } from "@/modules/tenants/current-tenant";
import { inviteUser, issueOrganizationInvitation } from "@/modules/users";
import { inviteUserInput } from "@/modules/users/contract";

import { requireUserInviter } from "./authorize";
import { invitationPayload, type InvitationPayload } from "./payload";

/**
 * §56.1's one route: a municipal administrator invites a colleague by email,
 * and MICS creates no user (PRD §56, §21.3; #60).
 *
 * There is no organization in the path, the query string or the body. The
 * invitation is issued for the organization the *hostname's* municipality is
 * reconciled to, read from the tenant row itself, so an organization id
 * arriving anywhere in the request takes no part in it (§14, §20.1, §80,
 * CODING_STANDARDS 1.1). An administrator of one municipality cannot invite
 * into another: on their own hostname they can only reach their own
 * organization, and on somebody else's they meet the same `NOT_FOUND` a
 * hostname belonging to nobody gets (§15, CODING_STANDARDS 7.2).
 *
 * `POST` and nothing else. There is no listing here yet — §56's screen is its
 * own surface — and there is deliberately no way to create a user or a mirror
 * row: the membership webhook (§16.3) stays the mirror's only writer, and
 * `tests/unit/invitation-boundary.test.ts` pins that no route can reach around
 * it.
 *
 * `201`, because a resource was created — in Clerk, which is where the whole
 * point of §56.1 is that it lives.
 *
 * `transactionalDb()` rather than the pooled client: the audit row commits in
 * a transaction of its own, which the `neon-http` driver cannot open at all
 * (§84, CODING_STANDARDS 4.2, 4.3). See `inviteUser` for why the invitation
 * cannot join it.
 *
 * An address that is already a member, or already invited, comes back as a
 * `VALIDATION_FAILED` naming the `emailAddress` field, so §56's form can
 * attach it to the input the administrator typed (§85, ADR-0015) — and no
 * second invitation is issued, which Clerk itself would have allowed.
 *
 * No cache revalidation: this surface writes no tenant row for a cached read
 * to be stale about, and the invitee's mirror row arrives later, through the
 * webhook, on its own path.
 */
export const POST = apiRoute(async (context, request) => {
  const tenant = requireUserInviter(context);

  // The organization from the tenant row rather than from the session context,
  // even though §20.1's reconciliation has already made the two agree: this is
  // the row a verified hostname resolved to, and it is where the hostname's
  // authority over the tenant actually lives (CODING_STANDARDS 1.1). It also
  // carries the hostname the invitee is sent back to, so one read answers both.
  const resolution = await currentTenant();
  const municipality = resolution.kind === "TENANT" ? resolution.tenant : null;
  const clerkOrgId = municipality?.clerkOrgId ?? null;

  if (municipality === null || clerkOrgId === null) {
    // Unreachable through session resolution, which refuses a tenant with no
    // organization before a handler runs (ADR-0005). Stated anyway rather than
    // asserted away: the alternative is a non-null assertion that would
    // silently invite into `undefined` if that ever changed.
    //
    // Through `sessionRefusalError` and not a hand-written `AppError`, so the
    // reason has one owner: `@/lib/auth/refusal` already decides what
    // `TENANT_NOT_PROVISIONED` is reported as, and a second spelling here
    // could drift from it and disclose the difference (§15,
    // CODING_STANDARDS 7.2).
    throw sessionRefusalError("TENANT_NOT_PROVISIONED");
  }

  // Parsed before Clerk is reached, so a malformed body is refused with nothing
  // sent and nobody invited (CODING_STANDARDS 2.4). This is also where §21.2's
  // closed role list is enforced: a role Clerk does not define never leaves the
  // process.
  const input = inviteUserInput.parse(await readJsonBody(request));

  const invitation = await inviteUser(tenant, transactionalDb(), issueOrganizationInvitation, {
    ...input,
    clerkOrgId,
    landingUrl: invitationLandingUrl(municipality.hostname, request.headers),
  });

  return apiSuccess<InvitationPayload>(invitationPayload(invitation), { status: 201 });
});
