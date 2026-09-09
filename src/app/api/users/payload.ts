// The narrow files rather than `@/modules/users`, which re-exports the
// repository and the database client with it. These types are erased, so the
// barrel would compile — but two `"use client"` dialogs import this file for
// `UserPayload`, and `tests/unit/client-server-boundary.test.ts` only scans
// files carrying the directive, so a value import added here later would reach
// the browser bundle and fail `pnpm build` outside the pull-request gate
// (CODING_STANDARDS 6.6).
import type { ActivationOutcome } from "@/modules/users/administration";
import type { MunicipalityUser } from "@/modules/users/repository";

/**
 * What §56's management surface puts on the wire (#61).
 *
 * No `municipalityId`. Every row in the response belongs to the hostname's
 * tenant, there was no parameter that could have named another, and echoing an
 * id back would suggest there had been (§14, CODING_STANDARDS 1.1).
 *
 * `clerkUserId` travels because it is the only thing the mirror holds that
 * identifies the person: §16.2 mirrors what Clerk asserts about a *membership*,
 * and a name and an email address are Clerk's own user record rather than this
 * table's. The screen shows it as the account's identifier.
 *
 * The timestamps are serialized here rather than left to `Response.json` to
 * turn a `Date` into a string behind the type's back — the payload type is what
 * a caller parses, so it says string.
 */
export type UserPayload = Omit<MunicipalityUser, "createdAt" | "updatedAt"> & {
  createdAt: string;
  updatedAt: string;
};

export function userPayload(user: MunicipalityUser): UserPayload {
  return {
    ...user,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

/**
 * What `GET /api/users` answers with: one page, and how many rows the filters
 * matched (§56, §82).
 *
 * The window is echoed back rather than left implicit, because the page renders
 * its own pagination from it and the values it sent may have been clamped —
 * §82's ceiling is the query's property, not the request's.
 */
export type UserListPayload = {
  users: UserPayload[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * What a deactivation or a reactivation answers with (§56.2).
 *
 * `membershipApplied` is on the wire because it is a fact about the outcome
 * rather than an implementation detail: a deactivation whose MICS half held and
 * whose Clerk revoke did not has closed the account to every request and left
 * the organization membership standing, and the screen has to say so instead of
 * reporting a clean success. See `@/modules/users/administration`.
 */
export type UserActivationPayload = {
  user: UserPayload;
  membershipApplied: boolean;
};

export function userActivationPayload(outcome: ActivationOutcome): UserActivationPayload {
  return {
    user: userPayload(outcome.user),
    membershipApplied: outcome.membershipApplied,
  };
}
