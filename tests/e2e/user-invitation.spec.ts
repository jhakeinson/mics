import type { Browser, BrowserContext, Page } from "@playwright/test";

import { ROLE_LABELS } from "../../src/app/settings/users/labels";
import { ERROR_MESSAGES } from "../../src/lib/errors/codes";

import { expect, test } from "./fixtures/tenant";
import { tenantBaseUrl, withPlatformPort } from "./fixtures/base-url";
import {
  actorUserId,
  clerkSessionConfig,
  sessionScopeKey,
  signIn,
} from "./fixtures/clerk-session";
import {
  botProtectionEnabled,
  deleteInvitee,
  findInvitee,
  freshInviteeAddress,
  INVITEE_PASSWORD,
  pendingInvitationsFor,
  revokeInvitation,
  type PendingInvitation,
} from "./fixtures/clerk-invitation";

/**
 * Tickets #60 and #65 in a browser (PRD §56.1, §21.3, §22.1, §85): a municipal
 * administrator invites a colleague *from the screen*, the colleague sets their
 * own credentials, arrives in their municipality's portal — and can do nothing
 * at all until somebody assigns them a barangay.
 *
 * #65 moved the first step. The invitation used to be posted by the test
 * itself, which proved the route and nothing about whether an administrator
 * could reach it; it now goes through §56's form, so a build with the route and
 * no screen fails here.
 *
 * This is the one assertion in the suite that watches a *person come into
 * existence*, and it is why it is a browser test rather than another
 * integration case. The integration suite already proves the route: the
 * organization is the hostname's, the role is checked against §21.2's closed
 * set, a second invitation is refused, the audit row names the actor and the
 * role they held. What it cannot prove is that the link Clerk sends actually
 * works, that the invitee — not the administrator — chooses the password, and
 * that the account which comes out the other end is scoped to nothing.
 *
 * The flip side — access appearing once a barangay *is* assigned — is not
 * here, and cannot be: §56.1's assignment surface is a later ticket, and the
 * invitee has no mirror row for one to be written to until the membership
 * webhook lands. The rule itself is proved at its own seam, in
 * `tests/integration/session-resolution.test.ts`, where a mirrored barangay
 * assignment resolves to `{ kind: "BARANGAY" }`.
 *
 * The last of those is the consequence §56.1 says matters most. A
 * barangay-scoped role with no barangay has empty scope, and empty scope has
 * to resolve to no access rather than to all access (CODING_STANDARDS 1.4).
 * The machinery for that is `resolveScope` and `requireScope` and it predates
 * this ticket; what is new here is proving it on somebody who genuinely just
 * arrived rather than on a fixture that was written to have no barangay.
 *
 * ## What it needs, and why the nightly run does not have it
 *
 * `.github/workflows/e2e.yml` holds no credential on purpose, so this file
 * skips there. To run it against the Clerk development instance:
 *
 * 1. `E2E_CLERK_USER_EMAIL` — the address of a user holding
 *    `org:municipal_admin` of the organization behind
 *    `E2E_ENABLED_TENANT_HOSTNAME`, which is where §21.3 puts
 *    `org:user:invite`. An address rather than a `user_…` id, because an id is
 *    minted by the instance and goes stale when it is rebuilt;
 *    `actorUserId` resolves the address and says so plainly when nobody has
 *    it. `E2E_CLERK_USER_ID` is still honoured. The same variables
 *    `feature-flag-gating.spec.ts` needs, and the same fixture reads them.
 * 2. That municipality seeded and attached to the organization
 *    (`clerk_org_id`), because §20 refuses a tenant that has none.
 * 3. A `users` mirror row for the inviter (§16.2), or session resolution
 *    refuses them as `NOT_MIRRORED` before any of this is reached. In a
 *    deployment the membership webhook writes it (§16.3); locally
 *    `pnpm db:mirror:reconcile --municipality <id>` converges it.
 * 4. The Clerk CLI authenticated on the machine (`clerk whoami`).
 * 5. Bot protection off on that development instance, because Clerk renders an
 *    interactive Cloudflare challenge on `<SignUp/>` otherwise and a test
 *    cannot solve one. Clerk's testing token does not help — it leaves
 *    `captcha_bypass` false on `/v1/client`, checked — so the instance setting
 *    is the switch:
 *
 *    ```bash
 *    clerk config patch --instance dev --yes \
 *      --json '{"auth_attack_protection":{"bot_protection":{"captcha_enabled":false}}}'
 *    ```
 *
 *    It is a *development* instance setting and it is the only reason this
 *    file cannot be run on demand against a stock one. Turn it back on
 *    afterwards; the production instance is §Phase 12's and is never touched.
 *
 * `docs/runbooks/e2e.md` is how to satisfy that list against the instance in
 * front of you — finding or creating the user with the `clerk` CLI rather than
 * reusing an id that may have gone stale, and why the webhook relay runs beside
 * every run.
 *
 * The invitee is created and deleted by the run. Their address ends in
 * `+clerk_test@example.com`, which a development instance accepts without a
 * mailbox and without sending mail, so no real inbox is involved.
 */

/**
 * The barangay-scoped surfaces, which a member with no barangay must not
 * reach.
 *
 * A list rather than one path, so a surface added in a later phase is added
 * here beside the assertion that it refuses an unassigned member. Today
 * `/api/audit-logs` is the whole of it: it is the only route paired with
 * `requireScope` rather than `requireMunicipalityWideScope`
 * (`src/app/api/audit-logs/authorize.ts`).
 */
const BARANGAY_SCOPED_SURFACES = ["/api/audit-logs"];

/** §56's management screen, which is where #65 put the invitation. */
const USERS_SCREEN = "/settings/users";

/**
 * The refusals a barangay-scoped surface may answer an unassigned member with,
 * and the point of the assertion.
 *
 * Two, because which one it is depends on how far the invitee has got rather
 * than on anything they may do. Before their membership webhook lands they
 * have no mirror row, and session resolution refuses that as `NOT_MIRRORED` —
 * reported as the `NOT_FOUND` a non-member and an unknown hostname both get
 * (§15, `src/lib/auth/refusal.ts`). Once the row exists they have a role and
 * no barangay, and `requireScope` refuses that as the `FORBIDDEN` an actor
 * holding no permission gets.
 *
 * What matters is that both are refusals the contract already had, with the
 * contract's own message: neither says "no scope", neither says "assign a
 * barangay", and neither is distinguishable from what somebody with no
 * business here at all is told. The test proves the last of those by
 * comparison rather than by inspection — the same account, on a municipality
 * it is a member of nothing in, has to get the same body back. An unfinished
 * setup discloses that it is unfinished nowhere (§85,
 * CODING_STANDARDS 7.1, 7.2).
 */
const REFUSALS = [
  { status: 404, code: "NOT_FOUND" },
  { status: 403, code: "FORBIDDEN" },
] as const;

/** Anything in a refusal body that would say the account is merely unfinished. */
const DISCLOSING = /barangay|scope|assign|unassigned|pending|invit/i;

type RefusalBody = { error: Record<string, unknown> & { code: string; message: string } };

/**
 * What a refusal is allowed to consist of: §85's three fields and nothing
 * else, with the message the *code* owns rather than one written at the throw
 * site.
 *
 * This is how "not a distinct no-scope disclosure" is checked. A refusal that
 * had grown a fourth field, or a message of its own, would be telling the
 * caller something about why — and the only thing there is to tell here is
 * that this account's setup is unfinished, which is exactly what must not
 * travel (§85, CODING_STANDARDS 7.1, 7.2). `fieldErrors` is absent for the
 * same reason: ADR-0015 admits it only where a form has an input to correct,
 * and there is nothing the invitee can type to fix this.
 */
function expectGenericRefusal(surface: string, status: number, body: RefusalBody): void {
  expect(
    REFUSALS.map((refusal) => refusal.status),
    `${surface} answered ${status}: ${JSON.stringify(body)}`,
  ).toContain(status);
  expect(Object.keys(body.error).sort()).toEqual(["code", "correlationId", "message"]);
  expect(body.error.message).toBe(ERROR_MESSAGES[body.error.code as keyof typeof ERROR_MESSAGES]);
  expect(JSON.stringify(body)).not.toMatch(DISCLOSING);
}

/**
 * The origin Clerk will send the invitee back to, read out of the accept
 * ticket.
 *
 * The ticket is a JWT and its `rurl` claim is the `redirect_url` the route
 * supplied, so this is the one place a test can see what an invitee would
 * actually be sent to without opening a mailbox. Decoded rather than verified:
 * the signature is Clerk's business, and nothing here trusts the value — it is
 * compared against the origin the run itself is browsing.
 */
function redirectUrlOf(ticket: string): string {
  const payload = ticket.split(".")[1];

  if (payload === undefined) {
    throw new Error(`the accept ticket had no payload: ${ticket.slice(0, 32)}…`);
  }

  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
    rurl?: string;
  };

  return claims.rurl ?? "";
}

/**
 * Runs a teardown step and reports rather than throws.
 *
 * A `finally` that throws replaces the failure it was cleaning up after, which
 * is how a nightly report comes to say the invitation could not be revoked
 * instead of saying what actually broke.
 */
async function quietly(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (thrown) {
    console.warn(`cleanup step failed: ${String(thrown)}`);
  }
}

const config = clerkSessionConfig(process.env);

test.describe("a colleague invited by email (§56.1)", () => {
  test.skip(
    config === null,
    "needs a Clerk development instance: set E2E_CLERK_USER_EMAIL and " +
      "E2E_ENABLED_TENANT_HOSTNAME (see the header of this file). The nightly " +
      "workflow holds no credential.",
  );

  /**
   * An impersonation round trip, an invitation, a sign-up that mints an
   * account, and two refusals is well past Playwright's default 30 seconds —
   * every one of them is a round trip to Clerk.
   */
  test.describe.configure({ timeout: 240_000 });

  /** Narrowed for the tests below; `test.skip` above is what makes it safe. */
  const session = config!;

  /** The municipality whose organization the inviter administers. */
  const tenantBase = () => tenantBaseUrl(withPlatformPort(session.enabledHostname, process.env));

  /** A signed-in browser on the tenant's origin. Closed by the caller. */
  async function signedInInviter(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({ baseURL: tenantBase() });
    const page = await context.newPage();

    await signIn(page, session.actor);
    await page.close();

    return context;
  }

  /**
   * Issues the invitation the way an administrator does: from §56's screen
   * (#65).
   *
   * Through the form and not through `request.post`, which is the whole of what
   * #65 changed. The route was already proved by the integration suite and by
   * this file's earlier shape; what was never proved is that a municipal
   * administrator can reach it *at all* without opening a terminal. A test that
   * posts the body itself would pass on a build with no form in it.
   *
   * Through the screen and never through Clerk, for the reason it always was:
   * an invitation created by the harness would prove nothing about the surface
   * under test.
   *
   * The response is read off the wire rather than asked for again, so the
   * payload assertions below are about what the *form's own* request came
   * back with.
   */
  async function issueInvitation(
    inviter: BrowserContext,
    emailAddress: string,
    role: keyof typeof ROLE_LABELS,
  ): Promise<{ id: string; emailAddress: string; role: string; expiresAt: string }> {
    const page = await inviter.newPage();

    try {
      await page.goto(USERS_SCREEN);

      await page.getByRole("button", { name: "Invite a colleague" }).click();

      const dialog = page.getByRole("dialog");

      await expect(dialog).toBeVisible();

      await dialog.getByLabel("Email address").fill(emailAddress);
      await dialog.getByLabel("Role").click();
      // The label the screen shows for that role, from the screen's own map,
      // so a rewording of the copy is not a broken test (§91).
      await page.getByRole("option", { name: ROLE_LABELS[role] }).click();

      /*
       * There *is* a barangay control now (#66, ADR-0017), and it is left
       * alone — which is the state the rest of this file is about. Choosing a
       * barangay at invite time is a convenience and never a requirement, so
       * an administrator who does not use it invites somebody who arrives
       * scoped to nothing and is refused everywhere (§56.1,
       * CODING_STANDARDS 1.4). That is the property under test below, and it
       * has to hold on the form as it is opened rather than only on a body
       * hand-written by a harness.
       *
       * Enabled for a barangay-level role and disabled for a municipality-wide
       * one, which is the UX half of §22.1's rule; the route refuses the
       * combination independently
       * (`tests/integration/user-invitation.test.ts`).
       */
      const barangay = dialog.getByLabel("Barangay");

      await expect(barangay).toBeVisible();

      if (role.startsWith("org:barangay_")) {
        await expect(barangay).toBeEnabled();
      } else {
        await expect(barangay).toBeDisabled();
      }

      const posted = page.waitForResponse(
        (response) =>
          response.url().includes("/api/users/invitations") &&
          response.request().method() === "POST",
      );

      await dialog.getByRole("button", { name: "Send invitation" }).click();

      const response = await posted;

      expect(
        response.status(),
        `the invitation was refused: ${await response.text()}`,
      ).toBe(201);

      const { data } = (await response.json()) as {
        data: { id: string; emailAddress: string; role: string; expiresAt: string };
      };

      // The accept link is deliberately absent from the payload — see
      // `src/app/api/users/invitations/payload.ts` — so that an administrator
      // cannot join the address they invited.
      expect(JSON.stringify(data)).not.toContain("ticket");
      expect(JSON.stringify(data)).not.toContain("clerk.accounts.dev");

      // And the screen says what actually happened. The invitee is not staff
      // yet — their mirror row arrives with the membership webhook (§16.3) and
      // not with this request — so the list they are returned to must not show
      // them, and must not imply it did.
      await expect(dialog).toBeHidden();
      await expect(page.getByText("They are not on this list yet.")).toBeVisible();
      // Scoped to the table rather than the page: the toast names the address
      // it was sent to, and it is the *staff list* that must not claim them.
      await expect(page.getByRole("table").getByText(emailAddress)).toHaveCount(0);

      return data;
    } finally {
      await page.close();
    }
  }


  /**
   * The invitee's own sign-up, on their municipality's origin.
   *
   * The ticket goes to *our* `/sign-up`, which is what AGENTS.md documents for
   * the sign-in side and what makes the account get created on the hostname
   * that is the tenant (CODING_STANDARDS 1.1). The password is typed into
   * Clerk's own form here, which is the property §56.1 asks for: the invitee
   * chooses it, and it never travels between two people.
   */
  async function acceptInvitation(
    browser: Browser,
    invitation: PendingInvitation,
  ): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext({ baseURL: tenantBase() });
    const page = await context.newPage();

    await page.goto(`/sign-up?__clerk_ticket=${invitation.ticket}`);

    // Clerk prefills the invited address and does not let it be changed, which
    // is the whole of "the invitation decides who this is".
    const password = page.locator('input[name="password"]');

    await expect(password).toBeVisible({ timeout: 30_000 });
    await password.fill(INVITEE_PASSWORD);
    // Submitted from the field rather than by clicking Clerk's button, whose
    // label is Clerk's copy and whose markup is Clerk's: a selector for either
    // is a test that breaks on somebody else's release note.
    await password.press("Enter");

    // The account exists once Clerk has navigated away from the sign-up route.
    await page.waitForURL((url) => !url.pathname.startsWith("/sign-up"), {
      timeout: 60_000,
    });

    return { context, page };
  }

  test("arrives in their municipality's portal and reaches nothing in it", async ({
    browser,
  }) => {
    // The one prerequisite the run can check for itself, and the reason it is
    // checked here rather than declared as an environment variable: the answer
    // belongs to the Clerk instance, and asking it is how the skip message
    // stays true when somebody changes the setting.
    test.skip(
      await botProtectionEnabled(),
      "needs bot protection off on the Clerk development instance — Clerk " +
        "renders an interactive challenge on the sign-up form otherwise, and " +
        "no test can solve one. See the header of this file for the command.",
    );

    const emailAddress = freshInviteeAddress();
    const inviter = await signedInInviter(browser);
    let invitation: PendingInvitation | undefined;
    let invitee: BrowserContext | undefined;
    let elsewhere: BrowserContext | undefined;

    try {
      const issued = await issueInvitation(inviter, emailAddress, "org:barangay_admin");

      expect(issued).toMatchObject({ emailAddress, role: "org:barangay_admin" });

      // Exactly one, and in the organization the *hostname* names — the
      // inviter administers a second municipality, and nothing they sent could
      // have named it (§14, §20.1).
      // The resolved id, not the address: this reads the *inviter's* own
      // organization memberships, which Clerk keys by user id.
      const pending = await pendingInvitationsFor(
        await actorUserId(session.actor),
        emailAddress,
      );

      expect(pending).toHaveLength(1);
      invitation = pending[0]!;
      expect(invitation.id).toBe(issued.id);
      expect(invitation.role).toBe("org:barangay_admin");

      // And the link Clerk emails lands somewhere that answers, and that can
      // finish the job. Both halves were wrong and both were found by watching
      // a real invitation fail (#65): the scheme and port now come from the
      // request's headers rather than from `request.url`, which names the host
      // the *server* listens on and so emailed every local invitee
      // `https://sanroque.localhost`, a URL nothing serves; and the path is
      // the sign-up page rather than the origin, because Clerk appends its
      // ticket here and expects a form, while the municipality's landing page
      // mounts none. Asserted on the ticket rather than by following the mail,
      // because the mail is Clerk's.
      expect(redirectUrlOf(invitation.ticket)).toBe(`${tenantBase()}/sign-up`);

      const accepted = await acceptInvitation(browser, invitation);

      invitee = accepted.context;
      // Accepting consumes it, so there is nothing left to revoke.
      invitation = undefined;

      // Their municipality's portal, by name. Not the platform's landing page,
      // which shows the platform's own heading (§8.1, §13).
      const landing = await accepted.page.goto("/");

      expect(landing?.status()).toBe(200);
      await expect(accepted.page.getByRole("heading", { level: 1 })).not.toHaveText(
        "Municipal Information & Consolidation System",
      );

      // And nothing inside it. §56.1's consequence, on somebody who genuinely
      // just arrived: a barangay-scoped role with no barangay reaches no rows.
      //
      // Compared against the same account on a municipality it holds no
      // membership of, which is the criterion: the two answers have to be the
      // same refusal. A distinct answer for "your setup is unfinished" would be
      // a disclosure however politely it was worded, and would tell a prober
      // which addresses have an account waiting on them.
      const inviteeId = await findInvitee(emailAddress);

      expect(inviteeId, `no Clerk user was created for ${emailAddress}`).toBeTruthy();

      elsewhere = await browser.newContext({
        baseURL: tenantBaseUrl(withPlatformPort(session.disabledHostname, process.env)),
      });

      const elsewherePage = await elsewhere.newPage();

      await signIn(elsewherePage, inviteeId!);
      await elsewherePage.close();

      // ADR-0004's key, taken from the application rather than assembled here
      // (`sessionScopeKey`). Without it a *mirrored* member's read is refused
      // as malformed before authorization is reached, and the run would be
      // asserting about a bad request rather than about scope. An invitee whose
      // membership has not been mirrored resolves to nobody and has no key —
      // and needs none, because their refusal comes first.
      const inviteeKey = await sessionScopeKey(invitee);
      const withKey = (surface: string) =>
        inviteeKey === null ? surface : `${surface}?scopeKey=${inviteeKey}`;

      for (const surface of BARANGAY_SCOPED_SURFACES) {
        const refused = await invitee.request.get(withKey(surface));
        // No key for this one on purpose: on a municipality they are a member
        // of nothing in, resolution refuses before the key is looked at
        // (`apiRoute`), so supplying one would prove nothing and imply the
        // refusal depended on it.
        const asNobody = await elsewhere.request.get(surface);

        const refusedBody = (await refused.json()) as RefusalBody;
        const asNobodyBody = (await asNobody.json()) as RefusalBody;

        // Both are refusals §85 already had, with the message the code owns
        // and nothing about a barangay in them. That is the property that has
        // to hold in every state, and it is what stops an unfinished setup
        // disclosing that it is unfinished (§85, CODING_STANDARDS 7.1, 7.2).
        expectGenericRefusal(surface, refused.status(), refusedBody);
        expectGenericRefusal(surface, asNobody.status(), asNobodyBody);

        // A non-member is refused the same way whatever else is true.
        expect(asNobodyBody.error.code).toBe("NOT_FOUND");

        // Which refusal the *invitee* gets depends on how far they have got,
        // and both answers are correct — so the run asserts the one that
        // matches the state it is in rather than pretending there is one.
        //
        // Before their membership webhook lands they have no mirror row, and
        // session resolution refuses that as the `NOT_FOUND` a non-member
        // gets. That is the stronger claim and it is asserted in full: the
        // same refusal, character for character, so a prober cannot tell an
        // account waiting on a barangay from an address with no account at
        // all.
        //
        // Once the row exists — which happens on any machine running
        // `pnpm webhooks`, and in a deployment always — they have a role and
        // no barangay, and `requireScope` refuses that as `FORBIDDEN`. The two
        // then differ by status, and that is not a disclosure: reaching it at
        // all requires holding this account's own session, and every member
        // without a scope gets the same answer whether or not they were
        // invited a minute ago. The generic-refusal assertions above are what
        // carry the disclosure property in this state, and the refusal itself
        // is pinned at the route seam in
        // `tests/integration/user-invitation.test.ts` ("refuses a barangay
        // role with no barangay assigned"), where it is asserted to name no
        // barangay, scope or assignment either.
        if (refusedBody.error.code === "NOT_FOUND") {
          expect(refused.status()).toBe(asNobody.status());
          expect(refusedBody.error.message).toBe(asNobodyBody.error.message);
        } else {
          expect(refusedBody.error.code).toBe("FORBIDDEN");
          expect(refused.status()).toBe(403);
        }
      }
    } finally {
      // Every step swallowed, and that is deliberate: a cleanup that threw
      // would replace the real failure with its own, and the real failure is
      // the only thing anybody reading a nightly report wants.
      await quietly(() => (invitation ? revokeInvitation(invitation) : Promise.resolve()));
      await quietly(() => elsewhere?.close() ?? Promise.resolve());
      await quietly(() => invitee?.close() ?? Promise.resolve());
      await quietly(() => inviter.close());
      // Last, and unconditionally: the run created an account on a shared
      // development instance and must not leave one behind — Clerk's free tier
      // caps an organization at five memberships, so a run that leaked one
      // would eventually be the reason the next one could not invite anybody.
      await quietly(() => deleteInvitee(emailAddress));
    }
  });
});
