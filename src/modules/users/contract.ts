import { z } from "zod";

import { BARANGAY_SCOPED_ROLES, ORGANIZATION_ROLES } from "@/lib/auth/scope";

/**
 * What a municipal administrator supplies about one of their municipality's
 * users (PRD §56), as one zod contract shared by the route handlers and the
 * management screen.
 *
 * Shared rather than restated, for `@/modules/barangays/contract`'s reason:
 * CODING_STANDARDS 2.4 wants validation at the boundary and typed values
 * inward, and a second copy in the browser would be the copy that drifts. The
 * browser's parse is a courtesy — the route parses the same schema again,
 * because the server enforces independently of the UI (§63,
 * CODING_STANDARDS 1.6).
 *
 * `municipalityId` is absent, and its absence is load-bearing: the municipality
 * is the hostname-resolved tenant and never something a caller names (§14,
 * CODING_STANDARDS 1.1). So is `clerkUserId` — a membership is not created
 * here. Users arrive by Clerk organization invitation and the webhook mirrors
 * them (§56.1); everything below acts on a row that already exists.
 *
 * This file imports zod and `@/lib/auth/scope`, which is pure, so the
 * `"use client"` screen can import it without pulling the repository and the
 * database driver into the browser bundle (CODING_STANDARDS 6.6).
 */

/** §56.2's two states, as the wire spells them. */
export const USER_STATUSES = ["ACTIVE", "INACTIVE"] as const;

export type UserStatusInput = z.infer<typeof userStatusInput>;

/**
 * Whether the user's account may act (§56.2).
 *
 * The status itself rather than a verb, as §55's barangay activation is: a
 * `/deactivate` beside a `/reactivate` would be two routes holding one
 * decision, and the reversibility §56.2 asks for — "reactivation brings someone
 * back from leave without a new invitation" — would live in whichever of them
 * was remembered.
 */
export const userStatusInput = z.object({
  status: z.enum(USER_STATUSES),
});

const BARANGAY_SCOPED: ReadonlySet<string> = new Set(BARANGAY_SCOPED_ROLES);

/**
 * Whether a barangay assignment means anything for a role (§22.1, §56.1).
 *
 * A municipality-wide role reaches every barangay's rows already, so a
 * barangay stored beside one narrows nothing and describes nothing — it is a
 * value a later reader would have to decide how to ignore. Refused rather than
 * stored, and refused here as well as in the module, so the form can say so
 * before it sends and the route can say so whatever the form did
 * (CODING_STANDARDS 1.6).
 *
 * Exported as a predicate because the screen has the same question to answer:
 * it disables the barangay picker for a municipality-wide role rather than
 * offering one whose every value the route refuses.
 */
export function barangayApplies(role: string): boolean {
  return BARANGAY_SCOPED.has(role);
}

/**
 * §56.1's one operation over two systems: the role, which is Clerk's, and the
 * barangay, which is MICS's.
 *
 * Both fields are required, and that is the contract rather than an
 * inconvenience — "the administrator sets both in a single action and never
 * learns there were two systems behind it". A patch that named one would make
 * the screen decide whether an unsent barangay meant *leave it* or *clear it*,
 * and §56.1's whole point is that there is one answer to give.
 *
 * `barangayId: null` is therefore a real value and not an omission: it clears
 * the assignment, which returns a barangay-scoped user to no access
 * (CODING_STANDARDS 1.4, `resolveScope`). That the id names one of this
 * municipality's own active barangays is not checkable here — it is a row, and
 * the module checks it against the resolved tenant (§14).
 */
export const userAssignmentInput = z.object({
  role: z.enum(ORGANIZATION_ROLES),
  barangayId: z.uuid().nullable(),
});

export type UserAssignmentInput = z.infer<typeof userAssignmentInput>;

/**
 * The filter value for the members §56.1 leaves unscoped: a role and no
 * barangay yet.
 *
 * A named literal rather than an empty string, because an absent query
 * parameter and one asking for the unassigned are different questions and a
 * blank would spell them the same. It is the question an administrator opens
 * this screen to ask — who is still waiting to be given access.
 */
export const UNASSIGNED_BARANGAY = "none";

/**
 * What the list may be ordered by (§56).
 *
 * A closed set, because it reaches an `ORDER BY`: sorting happens in the query
 * rather than in the page (CODING_STANDARDS 4.7), so a caller-supplied column
 * name is untrusted input that would otherwise choose one.
 */
export const USER_SORTS = ["role", "barangay", "status", "joined"] as const;

export type UserSort = (typeof USER_SORTS)[number];

export const USER_SORT_DIRECTIONS = ["asc", "desc"] as const;

export type UserSortDirection = (typeof USER_SORT_DIRECTIONS)[number];

export const DEFAULT_USER_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page. Enforced at the boundary here and again in the
 * repository, for `listAuditLogs`'s reason: the ceiling is a property of the
 * query rather than of the request.
 */
export const MAX_USER_PAGE_SIZE = 100;

/**
 * §56's filter, sort and page, parsed out of the query string.
 *
 * Every one of them ends up in the query and none of them in the page: a
 * municipality's whole staff fetched and sliced in memory fails at §82's scale
 * and returns rows the caller may not be entitled to hold
 * (CODING_STANDARDS 4.7). The state lives in the URL, which is what
 * CODING_STANDARDS 6.5 asks of a manual-mode table.
 *
 * Each filter is optional and an absent one narrows nothing. `barangayId`
 * carries the third possibility — `UNASSIGNED_BARANGAY`, which narrows to the
 * rows *with* no barangay — because "no filter" and "filter for none" are not
 * the same request.
 */
export const userListQuery = z.object({
  role: z.enum(ORGANIZATION_ROLES).optional(),
  barangayId: z.union([z.uuid(), z.literal(UNASSIGNED_BARANGAY)]).optional(),
  status: z.enum(USER_STATUSES).optional(),
  sort: z.enum(USER_SORTS).default("role"),
  direction: z.enum(USER_SORT_DIRECTIONS).default("asc"),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_USER_PAGE_SIZE)
    .default(DEFAULT_USER_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
});

export type UserListQuery = z.infer<typeof userListQuery>;

/**
 * The inputs a refusal can be about, so the screen can attach a server message
 * to the control that needs correcting (§85, ADR-0015).
 *
 * The keys are the request body's own vocabulary, which is the form's. A key
 * from a newer deployment is untrusted input like any other body and must not
 * become a control this build has no home for (CODING_STANDARDS 2.1).
 */
export const USER_ASSIGNMENT_FIELDS = ["role", "barangayId"] as const;

export type UserAssignmentField = (typeof USER_ASSIGNMENT_FIELDS)[number];

const ASSIGNMENT_FIELD_SET: ReadonlySet<string> = new Set(USER_ASSIGNMENT_FIELDS);

export function isUserAssignmentField(value: string): value is UserAssignmentField {
  return ASSIGNMENT_FIELD_SET.has(value);
}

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
 * name another one (§20.1, CODING_STANDARDS 1.1). That half is permanent.
 *
 * There *is* now a field for a barangay, and this comment used to say why there
 * was not: "a barangay is assigned in MICS after the membership exists (§56.1)
 * ... inviting somebody straight into a scope would invent an assignment nobody
 * made". The reasoning was about *inventing* one — the invitation had nobody's
 * decision to record, so a scope on it would have been the form's own. An
 * administrator explicitly choosing a barangay in the same action is not an
 * invention, so the objection does not apply and the decision is reversed
 * (#66, ADR-0017).
 *
 * What survives the reversal is §56.1's guarantee, and none of it is relaxed: a
 * member whose scope was never chosen has *no* access rather than all of it
 * (CODING_STANDARDS 1.4). `barangayId` is optional and defaults to null,
 * nothing turns an absent barangay into a default one, and the scope is not
 * applied here at all — the membership webhook is still the mirror's only
 * writer (§16.3, ADR-0005), and it applies the chosen barangay when the member
 * actually arrives.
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

/**
 * The message a barangay beside a municipality-wide role is refused with, in
 * one place because two layers say it: this contract, whose refinement the form
 * parses before it sends, and `requireScopableBarangay`, which refuses the same
 * combination against the rows for §56.1's assignment and for any caller that
 * is not the form (§63, CODING_STANDARDS 1.6, 2.4).
 *
 * The same sentence the assignment dialog already shows for the same rule, so
 * an administrator who meets it at invite time and again at assignment time is
 * not being told two different things about one decision.
 */
export const BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE =
  "A municipality-wide role already covers every barangay, so it cannot be assigned one.";

/**
 * §56.1's invitation: the address, the role, and — for a barangay-level role —
 * the barangay the invitee arrives in (#66).
 *
 * `barangayId` defaults to null rather than being required, and the default is
 * the criterion rather than a convenience: leaving the barangay unchosen stays
 * legal, and it resolves to no access until somebody assigns one
 * (CODING_STANDARDS 1.4). A required field would make the form claim a decision
 * the administrator had not made.
 *
 * The refinement is `barangayApplies` asked at the boundary — the same question
 * the assignment form asks and the same answer the assignment route enforces
 * (§22.1). A municipality-wide role reaches every barangay already, so a
 * barangay stored beside one narrows nothing and describes nothing; it is
 * refused rather than dropped, because dropping it would let a form send a
 * choice and be told nothing happened to it.
 *
 * That the id names one of *this* municipality's own active barangays is not
 * checkable here — it is a row. `requireScopableBarangay` checks it against
 * the hostname-resolved tenant, and refuses an inactive one, exactly as
 * `PATCH /api/users/[id]` does (§14, §47).
 */
export const inviteUserInput = z
  .object({
    emailAddress: invitedEmailAddress,
    role: invitedRole,
    barangayId: z.uuid().nullable().default(null),
  })
  .refine((input) => input.barangayId === null || barangayApplies(input.role), {
    path: ["barangayId"],
    message: BARANGAY_ON_MUNICIPALITY_WIDE_ROLE_MESSAGE,
  });

export type InviteUserInput = z.infer<typeof inviteUserInput>;


/**
 * The inputs an invitation's refusal can be about, so §56's form can attach a
 * server message to the control that needs correcting (§85, ADR-0015).
 *
 * `USER_ASSIGNMENT_FIELDS`'s reasoning, applied to the other form: the keys are
 * the request body's own vocabulary, and a key from a newer deployment is
 * untrusted input like any other body — it must not become a control this build
 * has no home for (CODING_STANDARDS 2.1).
 *
 * The role is absent, and that is the route's own shape rather than an
 * oversight: a role the closed list refuses is a `ZodError`, which
 * `mapErrorToContract` reports with no `fieldErrors` at all, so a `role` key
 * here would be a control waiting for a message nothing sends.
 *
 * `barangayId` is here because the route has two refusals about it that the
 * browser cannot produce for itself — a barangay outside the resolved tenant,
 * and one that has been deactivated — and both are a correction to the control
 * the administrator picked from (#66). The third rule about a barangay, that it
 * means nothing beside a municipality-wide role, is this contract's own
 * refinement: the browser's parse blames the picker for itself, and a caller
 * that is not the form gets a `ZodError`, which `mapErrorToContract` reports
 * with no `fieldErrors` at all.
 */
export const INVITE_USER_FIELDS = ["emailAddress", "barangayId"] as const;

export type InviteUserField = (typeof INVITE_USER_FIELDS)[number];

const INVITE_FIELD_SET: ReadonlySet<string> = new Set(INVITE_USER_FIELDS);

export function isInviteUserField(value: string): value is InviteUserField {
  return INVITE_FIELD_SET.has(value);
}
