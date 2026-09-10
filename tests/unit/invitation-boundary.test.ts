import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * #60's structural criterion, which no type can express: **MICS never creates
 * a user** (PRD §56.1, §21.3).
 *
 * §21.3 declares `org:user:invite` and deliberately no `org:user:create`. That
 * is only a real constraint if there is no other way in, so the two ways in
 * are pinned here:
 *
 * - Clerk's own user-creation endpoints, which would make an account without
 *   the invitee ever setting a credential — the one property §56.1 asks for.
 * - The mirror's writers, which would make a `users` row without a signed
 *   membership delivery behind it. #58's webhook is the mirror's only writer,
 *   and a route that wrote a row directly could invent a membership, a role,
 *   and — with `barangay_id` in reach — the scope this ticket exists to prove
 *   is absent (§16.3, §22.1, CODING_STANDARDS 1.4).
 *
 * Asserted over the whole of `src/` rather than over a list of allowed
 * callers, so a route, a page or a shared module added in a later phase is
 * covered the day it lands (CODING_STANDARDS 8.5). This is the same shape
 * `tests/unit/mirror-reconciliation-boundary.test.ts` uses, and for the same
 * reason: `src/app` alone would not be enough, because a `src/lib` or
 * `src/modules` file re-exported into a request path reaches a session without
 * any file under `src/app` naming it.
 */

/**
 * Ways Clerk's SDK brings a user into existence, by the method name each one
 * is called by.
 *
 * Names rather than import specifiers, because the SDK arrives as one client
 * object: `clerkClient()` is legitimately imported by the seams
 * `tests/unit/clerk-sdk-boundary.test.ts` lists, and what must be absent is
 * the call rather than the import.
 *
 * `createOrganizationInvitation` is deliberately not among them. It is the one
 * §56.1 asks for, and it is why this file is a list of everything *else*.
 */
const USER_CREATING_CALLS = [
  "createUser",
  "createSignInToken",
  // Clerk's *application* invitation, which invites somebody to the instance
  // rather than to an organization. It would create an account with no
  // municipality behind it, which is a member of nothing and a tenant of
  // nobody (§16, §20.1).
  "invitations.createInvitation",
  "users.createUser",
];

/**
 * The mirror's row writers, none of which has a caller outside the users
 * module.
 *
 * `applyMembershipEvent` and `recordUnmirroredEvent` are checked separately
 * below: both are the webhook route's, because both are what one delivery
 * comes to, and each has exactly one legitimate caller rather than none.
 */
const MIRROR_WRITERS = [
  "upsertMirroredMembership",
  "convergeMirroredMembership",
  "closeOutMirroredMembership",
];

/**
 * The pending scope's storage (#66, ADR-0017).
 *
 * Pinned for the same reason as the mirror's, and it is a *new* reach worth
 * naming: every write in that file belongs to a transaction that commits
 * something else beside it — the invitation's audit row (§84), or the mirror
 * write the scope is part of. A caller outside the module could record a scope
 * with nothing in the trail saying who chose it, or apply one without the
 * ordering guard (ADR-0005) — which is exactly the second writer §16.3 does not
 * have.
 */
const PENDING_STORAGE_SPECIFIER = '"@/modules/users/pending-invitations"';

/**
 * The mirror's storage, which those writers live in.
 *
 * The absolute specifier only. A relative `"./repository"` is every module's
 * own repository, so pinning it would be asserting something about
 * `@/modules/barangays` — the reach that matters is a file outside
 * `src/modules/users` naming the users' one.
 */
const MIRROR_REPOSITORY_SPECIFIER = '"@/modules/users/repository"';

/** The files that may reach the mirror's storage: the module's own. */
const USERS_MODULE_PREFIX = "src/modules/users/";

/**
 * The specifiers a file imports for their *values*, with `import type`
 * declarations dropped. Type-only imports are erased at compile time, so they
 * cannot reach anything at runtime.
 */
function valueImportsOf(source: string): string[] {
  return [...source.matchAll(/import\s+(type\s+)?[^;]*?from\s+("[^"]+")/g)]
    .filter(([, typeOnly]) => typeOnly === undefined)
    .map(([, , specifier]) => specifier);
}

/** The one route allowed to apply a membership delivery to the mirror (#58, §16.3). */
const WEBHOOK_ROUTE = "src/app/api/webhooks/clerk/route.ts";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = sourceFiles(join(process.cwd(), "src")).map((file) => ({
  path: relative(process.cwd(), file),
  source: readFileSync(file, "utf8"),
}));

describe("no route creates a user", () => {
  it("finds the files to check, so an empty glob cannot pass this file", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it.each(USER_CREATING_CALLS)("does not call %s anywhere in src/", (call) => {
    const callers = files
      .filter(({ source }) => source.includes(`${call}(`))
      .map(({ path }) => path);

    expect(callers).toEqual([]);
  });

  /**
   * The invitation seam is the one file that may add a person to a
   * municipality, and it must not be able to record the result itself: a seam
   * holding both the invitation and a mirror write could produce a `users` row
   * for a membership that does not exist yet, which is the state §56.1's whole
   * consequence — a role and no barangay — depends on not being fabricated.
   */
  it("issues an invitation from a seam that can write no row", () => {
    const seam = files.find(
      ({ path }) => path === "src/modules/users/clerk-invitations.ts",
    );

    expect(seam).toBeDefined();
    expect(seam!.source).not.toMatch(/from "@\/db\//);
    expect(seam!.source).not.toMatch(/from "\.\/repository"/);
    expect(seam!.source).toContain("createOrganizationInvitation");
  });
});

describe("the mirror's only writer", () => {
  it.each(MIRROR_WRITERS)("keeps %s inside the users module", (writer) => {
    const importers = files
      .filter(
        ({ path, source }) =>
          !path.startsWith(USERS_MODULE_PREFIX) && new RegExp(`\\b${writer}\\b`).test(source),
      )
      .map(({ path }) => path);

    expect(importers).toEqual([]);
  });

  /**
   * Value imports only. What this pin defends is that nothing outside the
   * module can *write* a mirror row, and an `import type` is erased before
   * anything runs — it carries no function to call. #61's
   * `src/app/api/users/payload.ts` is the case that made the distinction
   * necessary: it takes `MunicipalityUser` from the narrow file rather than
   * the barrel precisely so the database client cannot follow a later value
   * import into a `"use client"` bundle (CODING_STANDARDS 6.6), so the broad
   * form of this assertion punished the safer of the two spellings.
   */
  it("keeps the mirror's storage unreachable outside it", () => {
    const importers = files
      .filter(
        ({ path, source }) =>
          !path.startsWith(USERS_MODULE_PREFIX) &&
          valueImportsOf(source).includes(MIRROR_REPOSITORY_SPECIFIER),
      )
      .map(({ path }) => path);

    expect(importers).toEqual([]);
  });

  it("keeps the pending scope's storage unreachable outside it too (#66)", () => {
    const importers = files
      .filter(
        ({ path, source }) =>
          !path.startsWith(USERS_MODULE_PREFIX) &&
          valueImportsOf(source).includes(PENDING_STORAGE_SPECIFIER),
      )
      .map(({ path }) => path);

    expect(importers).toEqual([]);
  });

  it("still refuses a value import of the mirror's storage", () => {
    const valueImport = `import { listMunicipalityUsers } from ${MIRROR_REPOSITORY_SPECIFIER};`;
    const typeImport = `import type { MunicipalityUser } from ${MIRROR_REPOSITORY_SPECIFIER};`;

    expect(valueImportsOf(valueImport)).toContain(MIRROR_REPOSITORY_SPECIFIER);
    expect(valueImportsOf(typeImport)).not.toContain(MIRROR_REPOSITORY_SPECIFIER);
  });

  /**
   * `applyMembershipEvent` has exactly one caller, and it is the route that
   * has a Svix signature to show for it (§16.3). A second caller would be a
   * mirror write with nothing verifying the membership behind it, whatever
   * permission gated the route.
   */
  it.each(["applyMembershipEvent", "recordUnmirroredEvent", "retirePendingInvitation"])(
    "reaches %s from the webhook route and from nowhere else",
    (writer) => {
      const callers = files
        .filter(
          ({ path, source }) =>
            !path.startsWith(USERS_MODULE_PREFIX) && source.includes(writer),
        )
        .map(({ path }) => path);

      expect(callers).toEqual([WEBHOOK_ROUTE]);
    },
  );

  /**
   * The invitation route's own reach, stated rather than left to the checks
   * above: it is the route this ticket adds, and the acceptance criterion is
   * about *routes*, so the one that could most plausibly grow a mirror write
   * is named.
   */
  it("is not reachable from the invitation route", () => {
    const route = files.find(
      ({ path }) => path === "src/app/api/users/invitations/route.ts",
    );

    expect(route).toBeDefined();
    expect(route!.source).not.toMatch(/applyMembershipEvent|Mirror|users\/repository/);
  });

  /**
   * #66's scope does not change that answer. The invitation route names a
   * barangay, and what it does with it is hand it to `inviteUser`, which
   * records it against the *invitation* — there is no `users` row yet to write
   * it to, and no way to make one (§56.1).
   */
  it("records a chosen scope without reaching a row that does not exist (#66)", () => {
    const route = files.find(
      ({ path }) => path === "src/app/api/users/invitations/route.ts",
    );

    expect(route!.source).toContain("barangayId");
    expect(valueImportsOf(route!.source)).not.toContain(PENDING_STORAGE_SPECIFIER);
  });

  /** And #68's second invitation surface answers the same way (§21.4). */
  it("is not reachable from the platform invitation route either (#68)", () => {
    const route = files.find(({ path }) => path === PLATFORM_INVITATION_ROUTE);

    expect(route).toBeDefined();
    expect(route!.source).not.toMatch(/applyMembershipEvent|Mirror|users\/repository/);
    expect(valueImportsOf(route!.source)).not.toContain(PENDING_STORAGE_SPECIFIER);
  });
});

/**
 * §21.4's boundary as a property of the source, which is where the half no type
 * expresses lives (#68).
 *
 * Both directions matter. A platform invitation must be reached through
 * `platformRoute` and no other wrapper, because that is the seam that refuses a
 * request carrying a tenant or an organization *before* asking about the grant
 * — which is the whole of "`org:user:invite`, however privileged its holder,
 * cannot reach this surface". And the municipal route must gain no platform
 * branch, because its municipality comes from the hostname and may come from
 * nowhere else (§14, CODING_STANDARDS 1.1).
 */
const MUNICIPAL_INVITATION_ROUTE = "src/app/api/users/invitations/route.ts";
const PLATFORM_INVITATION_ROUTE =
  "src/app/api/municipalities/[id]/invitations/route.ts";

describe("the two invitation surfaces stay two surfaces (§21.4)", () => {
  const sourceOf = (path: string) => files.find((file) => file.path === path)?.source;

  it("reaches the platform invitation only through platformRoute", () => {
    const route = sourceOf(PLATFORM_INVITATION_ROUTE);

    expect(route).toBeDefined();
    expect(route).toMatch(/platformRoute\(\s*"municipality\.user\.invite"/);
    // `apiRoute` would be the same pipeline without §21.4's check, and a route
    // that used it would be reachable by any signed-in member.
    expect(valueImportsOf(route!)).not.toContain('"@/lib/api/route"');
  });

  /**
   * The criterion in the ticket's own words: the municipal route "does not
   * accept a municipality from the body, header or query string, and gains no
   * platform branch". The contract it parses has no field for one, so the
   * assertion worth making here is that the route names neither the platform
   * wrapper nor a platform permission.
   */
  it("leaves the municipal invitation with no platform branch", () => {
    const route = sourceOf(MUNICIPAL_INVITATION_ROUTE);

    expect(route).toBeDefined();
    expect(route).not.toContain("platformRoute");
    expect(route).not.toContain("municipality.user.invite");
    expect(route).not.toMatch(/municipalityId/);
  });

  /**
   * A platform permission is not a Clerk permission and is not in §21.3's
   * matrix: nothing in a token carries one, and `pnpm clerk:roles:apply`
   * reconciles nothing here. A diff in `role-matrix.ts` would mean the
   * permission went in the wrong place.
   */
  it("declares the permission outside the organization matrix", () => {
    expect(sourceOf("src/lib/auth/platform.ts")).toContain('"municipality.user.invite"');
    expect(sourceOf("src/lib/authorization/role-matrix.ts")).not.toContain(
      "municipality.user.invite",
    );
  });
});
