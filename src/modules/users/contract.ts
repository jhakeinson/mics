import { z } from "zod";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";

/**
 * What a municipal administrator supplies to bring a colleague into their
 * municipality (PRD §56.1), as one zod contract shared by the route handler and
 * §56's form.
 *
 * Shared rather than restated, for the reason
 * `@/modules/barangays/contract` gives: CODING_STANDARDS 2.4 wants validation
 * at the boundary and typed values inward, and a second copy in the browser
 * would be the copy that drifts.
 *
 * There is no field here for a municipality, and its absence is the whole of
 * §14 in this surface: the organization the invitation is issued for is the
 * hostname-resolved tenant's own `clerk_org_id`, so a caller has nowhere to
 * name another one (§20.1, CODING_STANDARDS 1.1). There is no field for a
 * barangay either — a barangay is assigned in MICS *after* the membership
 * exists (§56.1), which is the gap this whole ticket is about, and inviting
 * somebody straight into a scope would invent an assignment nobody made.
 *
 * This file imports zod and `@/lib/auth/scope`, which is pure, so §56's
 * `"use client"` form can import it without pulling the repository and the
 * database driver into the browser bundle (CODING_STANDARDS 6.6).
 */

/**
 * The address the invitation is sent to.
 *
 * Lowercased, and that is load-bearing rather than tidy: the refusal of an
 * address that is already invited (§85) compares this value against the
 * organization's pending invitations, and two spellings of one mailbox would
 * make that comparison miss and issue a second invitation. Clerk normalizes
 * the same way, so the value stored there and the value audited here are one
 * string.
 *
 * `.email()` and nothing stricter. Whether the mailbox exists is not a
 * question a regular expression answers — the invitation arriving is what
 * answers it — and a municipality's staff addresses are on domains the
 * platform has no list of.
 */
const invitedEmailAddress = z
  .string()
  .trim()
  .min(1, "Enter the colleague's email address.")
  .max(320)
  .toLowerCase()
  // Piped rather than chained, because the normalization has to happen before
  // the format check rather than after it: `"  Ana@Example.COM "` is a valid
  // address and a chained check would refuse it on the whitespace it was about
  // to trim.
  .pipe(z.email("Enter a valid email address."));

/**
 * The role the invitee joins with (§21.2), checked at the boundary against the
 * closed list (CODING_STANDARDS 2.4).
 *
 * §21.2's four roles are Clerk's own custom roles, so a role this build has
 * never heard of is a role Clerk does not define: sending it would be refused
 * by Clerk as a missing resource, and reported to the administrator as our
 * fault rather than as their typo. Refused here instead, as the field-level
 * answer a form can show (§85).
 *
 * All four are invitable, including the two municipality-wide ones. §21.3
 * grants `org:user:invite` to `org:municipal_admin` alone
 * (`@/lib/authorization/role-matrix`), so the actor who reaches this is already
 * the municipality's administrator and inviting a second one is theirs to do;
 * a barangay-scoped invitee is the case §56.1 describes, and arrives scoped to
 * nothing until §56.1's assignment.
 */
const invitedRole = z.enum(ORGANIZATION_ROLES, {
  message: "Choose one of the platform's roles.",
});

export const inviteUserInput = z.object({
  emailAddress: invitedEmailAddress,
  role: invitedRole,
});

export type InviteUserInput = z.infer<typeof inviteUserInput>;
