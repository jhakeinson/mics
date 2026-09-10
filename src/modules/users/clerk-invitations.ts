import { clerkClient } from "@clerk/nextjs/server";

import type { OrganizationRole } from "@/lib/auth/scope";

/**
 * The Clerk half of §56.1: the organization invitation that is the only way a
 * colleague comes to exist in MICS.
 *
 * One seam, for the reason `./clerk-memberships.ts` and
 * `@/modules/municipalities/organizations.ts` are each one, and the reason
 * `tests/unit/clerk-sdk-boundary.test.ts` pins the files allowed to import the
 * SDK at all. This one earns its line on the *writing* side of that argument:
 * it is the only place in the codebase that can add a person to a
 * municipality, and MICS deliberately has no way to create a user
 * (§21.3 declares `org:user:invite` and no create permission).
 *
 * `clerkClient()` rather than `createClerkClient` with an explicit key, which
 * is the opposite of `./clerk-memberships.ts` and for the opposite reason: the
 * only caller here is a route handler inside a request, so the Next SDK's
 * request-scoped accessor is the one that resolves the deployment's keys
 * (CODING_STANDARDS 3.1 is satisfied by the SDK reading them, not by this file
 * naming them).
 *
 * Nothing here writes a mirror row. §16.3's membership webhook stays the
 * mirror's only writer, and the row for this invitee appears when they accept
 * — which is exactly why they arrive scoped to nothing (§22.1, §56.1).
 * `tests/unit/invitation-boundary.test.ts` pins that.
 *
 * ## No `inviterUserId`
 *
 * Clerk's create takes one, and passing it would be the obvious thing: the
 * dashboard would then name the administrator beside the invitation. It is
 * deliberately absent, because supplying it makes Clerk enforce *its own*
 * `org:sys_memberships:manage` on that user — the API answers
 * `missing_organization_permission` for a member who does not hold it — and
 * §21.3's matrix declares MICS's permissions and no Clerk system ones
 * (ADR-0014). Granting one to make this field work would hand every municipal
 * administrator the ability to manage memberships through Clerk's own surfaces,
 * where none of §56's rules apply. So the invitation is issued with the
 * instance's own authority, MICS decides who may ask for it
 * (`requireUserInviter`), and "who let this person in" is answered by the audit
 * row §46 writes rather than by a field in Clerk.
 */

/**
 * Clerk's page size for the pending-invitation read below, and its bound.
 *
 * Small deliberately, the same choice `./clerk-memberships.ts` argues: a page
 * size well under Clerk's maximum makes the multi-page path the ordinary one
 * rather than a branch that first runs in production. A municipality's
 * outstanding invitations are a handful — Clerk's free tier caps a whole
 * organization at five memberships — so the bound is never approached, and
 * reaching it means the read is not converging and planning off a partial list
 * would let a second invitation through.
 */
const PAGE_SIZE = 50;
const MAX_PAGES = 100;

/** Clerk's own answer for an address that already holds a membership. */
const ALREADY_A_MEMBER_CODE = "already_a_member_in_organization";

export type IssuedInvitation = {
  /** Clerk's invitation id, which §56's screen revokes by. */
  readonly id: string;
  readonly emailAddress: string;
  /**
   * The role that was *asked* for, not Clerk's echo of it.
   *
   * They are the same string — Clerk refuses a role it does not define — and
   * the requested one is the one already narrowed to §21.2's closed set, so
   * reporting the echo would be widening the type back to `string` in exchange
   * for nothing.
   */
  readonly role: OrganizationRole;
  readonly expiresAt: Date;
};

/**
 * What issuing one invitation can come to. A closed union rather than a throw
 * for the two refusals, because both are ordinary answers a form has to show
 * (§85) rather than faults — the same reading `normalizeHostname` takes of a
 * malformed hostname (CODING_STANDARDS 2.1).
 */
export type InvitationOutcome =
  | { readonly kind: "ISSUED"; readonly invitation: IssuedInvitation }
  /** Clerk already holds a membership for this address in this organization. */
  | { readonly kind: "ALREADY_A_MEMBER" }
  /** Clerk already holds a *pending* invitation for it. */
  | { readonly kind: "ALREADY_INVITED" };

export type InvitationRequest = {
  readonly clerkOrgId: string;
  readonly emailAddress: string;
  readonly role: OrganizationRole;
  /**
   * Where the invitee lands once they have set their credentials — their own
   * municipality's portal (§56.1), and never the platform's hostname.
   *
   * Built by `tenantOrigin` in `@/lib/tenant/origin`, whose host is always a
   * hostname the `municipality_domains` row vouched for
   * (CODING_STANDARDS 2.3).
   */
  readonly landingUrl: string;
};

/**
 * Injected into `inviteUser` (ADR-0002's shape), so §56.1's operation — the
 * refusals, the audit row, the transaction — is drivable in an integration test
 * against the real database and a stand-in Clerk. The alternative is that the
 * only proof the audit row commits with the invitation needs a live instance.
 */
export type OrganizationInvitationIssuer = (
  request: InvitationRequest,
) => Promise<InvitationOutcome>;

/**
 * Whether Clerk refused because the address is already a member.
 *
 * Read off the API error's own `code` rather than its message, and narrowed
 * structurally rather than with an `instanceof` against the SDK's error class:
 * a thrown value is untrusted here in the same way a response body is
 * (CODING_STANDARDS 2.1), and anything that is not this exact refusal has to
 * fall through and be reported as a fault. A rate limit or an expired secret
 * read as "already a member" would tell an administrator their colleague is
 * already in when they are not.
 */
function isAlreadyAMember(thrown: unknown): boolean {
  if (typeof thrown !== "object" || thrown === null) {
    return false;
  }

  const { errors } = thrown as { errors?: unknown };

  return (
    Array.isArray(errors) &&
    errors.some(
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === ALREADY_A_MEMBER_CODE,
    )
  );
}

/**
 * Whether the organization already has a pending invitation for `emailAddress`.
 *
 * This check exists because Clerk does not make it. A second
 * `createOrganizationInvitation` for an address that already has one *succeeds*
 * — Clerk revokes the earlier invitation and issues a fresh one — so relying on
 * its refusal the way `createBarangay` relies on a unique constraint
 * (ADR-0015) would silently invalidate a link a colleague may already be
 * holding. §56.1's answer is to refuse the administrator instead, and this read
 * is what lets it.
 *
 * A read-then-write has a window, and it is bounded rather than closed: two
 * administrators inviting one address in the same instant would both pass this
 * read, and Clerk's own replacement then leaves one pending invitation and one
 * revoked — never two live links. Closing the window is not available, because
 * the constraint would have to be Clerk's and Clerk does not have one.
 */
async function hasPendingInvitation(
  client: Awaited<ReturnType<typeof clerkClient>>,
  clerkOrgId: string,
  emailAddress: string,
): Promise<boolean> {
  // Both sides, rather than trusting the caller to have normalized. The route
  // reaches this through `inviteUserInput`, which lowercases (`./contract`) —
  // but `OrganizationInvitationIssuer` is exported with a plain `string`, so a
  // caller that had not would compare `"Ana@example.com"` against Clerk's
  // `"ana@example.com"`, miss, and issue the second invitation this read
  // exists to prevent. Clerk revokes the live link when it does, which is the
  // one outcome §56.1 cannot have.
  const wanted = emailAddress.toLowerCase();

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data } = await client.organizations.getOrganizationInvitationList({
      organizationId: clerkOrgId,
      // Pending only. A revoked or an accepted invitation is not a reason to
      // refuse: a member who left and is being asked back has an accepted
      // invitation in their history, and Clerk's own membership check is what
      // refuses them if they are still in.
      status: ["pending"],
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    });

    if (data.some((invitation) => invitation.emailAddress.toLowerCase() === wanted)) {
      return true;
    }

    if (data.length < PAGE_SIZE) {
      return false;
    }
  }

  throw new Error(
    `Clerk did not stop paginating ${clerkOrgId}'s invitations within ` +
      `${MAX_PAGES} pages of ${PAGE_SIZE}`,
  );
}

export const issueOrganizationInvitation: OrganizationInvitationIssuer = async (request) => {
  const client = await clerkClient();

  if (await hasPendingInvitation(client, request.clerkOrgId, request.emailAddress)) {
    return { kind: "ALREADY_INVITED" };
  }

  try {
    const invitation = await client.organizations.createOrganizationInvitation({
      organizationId: request.clerkOrgId,
      emailAddress: request.emailAddress,
      role: request.role,
      redirectUrl: request.landingUrl,
    });

    return {
      kind: "ISSUED",
      invitation: {
        id: invitation.id,
        emailAddress: invitation.emailAddress,
        role: request.role,
        // Clerk sends milliseconds since the epoch, as it does on the webhook.
        expiresAt: new Date(invitation.expiresAt),
      },
    };
  } catch (thrown) {
    if (isAlreadyAMember(thrown)) {
      return { kind: "ALREADY_A_MEMBER" };
    }

    throw thrown;
  }
};
