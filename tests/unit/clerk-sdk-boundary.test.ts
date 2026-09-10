import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Two invariants of ticket #26 that no type can express.
 *
 * Claims are read through the Clerk SDK and never by parsing the session token
 * (§16.1): claim names differ between token versions, and a hand-rolled parse
 * would be a second, unverified verification of a signature.
 *
 * And session resolution is *one* function, so there is no second path that
 * reads a claim and skips the §20 reconciliation or the account-status check
 * (CODING_STANDARDS 1.7, 1.8). Both are enforced by pinning which files may
 * reach the SDK at all; a new one is a reviewable diff rather than an accident.
 *
 * `src/modules/auth/account-status.ts` came *off* the list in #59: the status is
 * `users.status` now (§56.2), so the seam reads the mirror and touches no SDK.
 */

const SOURCE_ROOT = join(process.cwd(), "src");

/**
 * The files allowed to import Clerk's server SDK, and why each one is.
 *
 * The specifier the check below matches is `@clerk/nextjs/server` *or*
 * `@clerk/nextjs/webhooks`. It was the first alone until #58, and widening it
 * tightens the pin rather than relaxing it: the webhook verifier is server SDK
 * too, and a list that did not see it would have let the one file that verifies
 * a signature import Clerk without appearing here.
 *
 * The list covers `src/` only, which is the whole of what a request can reach.
 * `scripts/` deliberately holds no SDK call of its own: the mirror
 * reconciliation's command goes through `clerk-memberships.ts` below rather
 * than calling Clerk itself, so an operator's command and a request read the
 * organization through the same seam.
 */
const CLERK_SERVER_IMPORTERS = [
  // The one resolution: `auth()` for the claims, `clerkClient()` for the
  // membership the §20.1 re-scoping needs.
  "src/modules/auth/session.ts",
  // The §21.1 platform grant, re-read on every platform-scoped call (#27).
  "src/modules/auth/super-admin.ts",
  // The Clerk half of ADR-0005: the Organization a municipality is provisioned
  // with, reached from one seam so a retry cannot create a second one (#29).
  "src/modules/municipalities/organizations.ts",
  // `clerkMiddleware` itself, plus the route matcher it consults.
  "src/proxy.ts",
  // The Svix signature over the webhook body (#58, §16.3) — `verifyWebhook`
  // from `@clerk/nextjs/webhooks`. It earns a line for the same reason session
  // resolution does: the signature is verified once, by the SDK, and a
  // hand-rolled HMAC would be a second unverified verification.
  "src/modules/users/clerk-signature.ts",
  // The memberships an organization currently has (#62, §16.3) —
  // `createClerkClient` and `organizations.getOrganizationMembershipList`. The
  // mirror reconciliation reads the Clerk side from here, and it earns a line
  // for the seam reason rather than the verification one: it is the second
  // place a membership's role can be learned, so it is worth being one file
  // that a diff shows.
  "src/modules/users/clerk-memberships.ts",
  // The membership *writes* §56 needs (#61, §56.1, §56.2) — the role on a
  // membership, and whether the membership exists at all. Added deliberately,
  // and it is the first entry that changes Clerk's mind about a user rather
  // than reading it: §56.1's role assignment and §56.2's revoke both happen
  // here, so "what can take somebody's access away" is one file a diff shows.
  // Kept apart from the read seam above because the two resolve their client
  // differently — that one has no request behind it, these are request-time.
  "src/modules/users/clerk-memberships-write.ts",
  // §56.1's organization invitation (#60) — `clerkClient()` and
  // `organizations.createOrganizationInvitation`, plus the pending-invitation
  // read that keeps a second invitation from being issued. It earns a line on
  // the *writing* side of the argument the entries above make: MICS declares
  // `org:user:invite` and no create permission (§21.3), so this is the only
  // place in the codebase that can bring a person into a municipality at all,
  // and one file is what makes that checkable rather than believed.
  "src/modules/users/clerk-invitations.ts",

];

/** Ways a session token gets parsed by hand instead of verified by the SDK. */
const JWT_PARSING = [
  /\bjose\b/,
  /jsonwebtoken/,
  /\bdecodeJwt\b/,
  /\bverifyToken\b/,
  /\bjwtDecode\b/,
  /atob\s*\(/,
  /__session/,
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = sourceFiles(SOURCE_ROOT).map((file) => ({
  path: relative(process.cwd(), file),
  source: readFileSync(file, "utf8"),
}));

describe("Clerk's server SDK", () => {
  it(
    "is imported only where session resolution, the proxy, the webhook, the " +
      "mirror read and the invitation need it",
    () => {
      const importers = files
        .filter(({ source }) => /from "@clerk\/nextjs\/(?:server|webhooks)"/.test(source))
        .map(({ path }) => path);

      expect(importers.sort()).toEqual([...CLERK_SERVER_IMPORTERS].sort());
    },
  );
});

describe("nothing parses the session token", () => {
  it.each(JWT_PARSING.map((pattern) => pattern.source))("has no use of %s", (source) => {
    const pattern = new RegExp(source);
    const offenders = files
      .filter((file) => pattern.test(file.source))
      .map((file) => file.path);

    expect(offenders).toEqual([]);
  });
});

/**
 * The webhook verifier is handed the request it was given, never a rebuilt one.
 *
 * `new NextRequest(request)` type-checks, passes every test in this suite and
 * the integration suite, and cannot verify a single real webhook: under the
 * running server the re-wrapped object is not the `NextRequest` the Clerk
 * bundle closes over, so reading it throws "Cannot read private member #state",
 * which surfaces as an invalid signature — a refusal that reads like Clerk's
 * fault rather than ours. Vitest and plain Node resolve one copy of the class
 * and are therefore blind to it, which is why this is a source pin and not a
 * behavioural test: the only seam that can catch it here is the spelling.
 */
describe("the webhook verifier's request", () => {
  it("is not reconstructed before verification", () => {
    const source = readFileSync(
      resolve(process.cwd(), "src/modules/users/clerk-signature.ts"),
      "utf8",
    );
    // Comments stripped, because the one above the call deliberately names the
    // spelling this forbids — the pin is about what runs, not what is explained.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    expect(code).toContain("verifyWebhook(request as NextRequest");
    expect(code).not.toMatch(/new\s+NextRequest\s*\(/);
  });
});
