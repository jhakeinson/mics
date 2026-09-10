import { execFile } from "node:child_process";

/**
 * The harness half of §56.1, and the reason a browser can prove it without a
 * credential in the repository.
 *
 * A journey that ends in a *new person* cannot be set up the way the other
 * specs are set up. `./clerk-session.ts` impersonates a user that already
 * exists; this one has to watch an account come into being, which means
 * reading the invitation Clerk would have emailed and deleting the user
 * afterwards.
 *
 * Both go through `clerk api`, which the authenticated CLI signs for us
 * (AGENTS.md). Nothing here reads `CLERK_SECRET_KEY`: the invitation link and
 * the user deletion are development-instance operations performed by the
 * operator's own CLI session, so the suite stays secretless the way
 * `.github/workflows/e2e.yml` requires (CODING_STANDARDS 3.3).
 *
 * The application's own invitation route deliberately does *not* return the
 * accept link — see `src/app/api/users/invitations/payload.ts` — so this is
 * the only way to get at it, which is the property being preserved rather than
 * an inconvenience.
 */

/**
 * Clerk's test-mode mailbox suffix. An address ending in
 * `+clerk_test@example.com` is accepted by a development instance without a
 * real mailbox behind it and without an email being sent, which is what makes
 * a per-run invitee safe to create: nothing leaves Clerk, and nobody's inbox
 * is involved.
 */
const TEST_MAILBOX_SUFFIX = "+clerk_test@example.com";

/**
 * A fresh invitee per run.
 *
 * Unique, because the pending-invitation refusal this ticket adds is real: a
 * reused address would be refused on the second run rather than invited, and
 * the failure would look like the application's rather than the harness's.
 */
export function freshInviteeAddress(): string {
  return `mics-invitee-${Date.now()}-${Math.floor(Math.random() * 1e6)}${TEST_MAILBOX_SUFFIX}`;
}

/**
 * A password a development instance accepts: long enough for the instance's
 * minimum and not a breached one, since Clerk checks against HIBP.
 *
 * Not a credential in the sense CODING_STANDARDS 3.3 means: it belongs to a
 * throwaway account this run creates and deletes, on a development instance,
 * and it is never a real person's.
 */
export const INVITEE_PASSWORD = "correct-horse-battery-staple-9174";

/** Long enough for a round trip to Clerk, short enough to fail as a hang. */
const CLI_TIMEOUT_MS = 30_000;

/**
 * One `clerk api` call.
 *
 * `execFile` with **stdin closed**, and that is not incidental: `clerk api`
 * accepts a request body on stdin (`-d -`), so with an open pipe and no TTY it
 * waits for one and never returns. Playwright gives a spawned process a pipe,
 * so the call hangs until the test's own timeout — which reads as the
 * application being slow rather than as the harness holding a pipe open. Hence
 * the explicit `end()`, and a timeout of its own so a future hang fails as one.
 *
 * `promisify(execFile)` cannot do this — it does not hand back the child — so
 * the promise is built here. `./clerk-session.ts` uses the promisified form
 * safely because `clerk impersonate` reads no stdin.
 */
function clerkCli<T>(args: readonly string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "clerk",
      [
        ...args,
        // Never the default, and never prod: `--instance dev` explicitly,
        // because the CLI resolves the default from the linked application
        // (AGENTS.md).
        "--instance",
        "dev",
      ],
      { timeout: CLI_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          reject(new Error(`clerk ${args.join(" ")} failed: ${error.message}`));

          return;
        }

        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          reject(
            new Error(`clerk ${args.join(" ")} printed no JSON: ${stdout.slice(0, 200)}`),
          );
        }
      },
    );

    child.stdin?.end();
  });
}

function clerkApi<T>(path: string, method?: "DELETE" | "POST"): Promise<T> {
  return clerkCli<T>([
    "api",
    path,
    // `-d "{}"` for every write: Clerk's API refuses a POST with no content
    // type, and the CLI only sets one when it has a body to send.
    ...(method ? ["-X", method, "--yes", ...(method === "POST" ? ["-d", "{}"] : [])] : []),
  ]);
}

type ClerkInvitation = {
  id: string;
  organization_id: string;
  email_address: string;
  role: string;
  status: string;
  url: string | null;
};

type ClerkMembership = { organization: { id: string } };

/**
 * Clerk's Backend API answers a list in two shapes — `{ data }` for the
 * paginated endpoints and a bare array for `GET /users` — so the harness
 * normalizes rather than assuming one.
 */
type Listed<T> = { data: T[] } | T[];

function rows<T>(listed: Listed<T>): T[] {
  return Array.isArray(listed) ? listed : listed.data;
}

/**
 * Every organization the inviter is a member of.
 *
 * The route under test never says which organization it issued the invitation
 * for — that is §14's whole point, the organization is the hostname's and is
 * not echoed back (`payload.ts`) — so the harness finds the invitation by
 * looking where the inviter could possibly have issued one. That is a stronger
 * check than being told: the assertion that follows is that it landed in the
 * organization the *hostname* names and in no other.
 */
async function inviterOrganizations(inviterUserId: string): Promise<string[]> {
  const listed = await clerkApi<Listed<ClerkMembership>>(
    `/users/${inviterUserId}/organization_memberships?limit=100`,
  );

  return rows(listed).map((membership) => membership.organization.id);
}

export type PendingInvitation = {
  readonly id: string;
  readonly organizationId: string;
  readonly emailAddress: string;
  readonly role: string;
  /** The ticket off Clerk's accept URL, which our own `/sign-up` route takes. */
  readonly ticket: string;
};

/**
 * The pending invitations any of the inviter's organizations holds for
 * `emailAddress`.
 *
 * Plural on purpose: "exactly one, and it is in the tenant's organization" is
 * the assertion, so the harness has to be able to report two.
 */
export async function pendingInvitationsFor(
  inviterUserId: string,
  emailAddress: string,
): Promise<PendingInvitation[]> {
  const organizations = await inviterOrganizations(inviterUserId);
  const found: PendingInvitation[] = [];

  for (const organizationId of organizations) {
    const listed = await clerkApi<Listed<ClerkInvitation>>(
      `/organizations/${organizationId}/invitations?status=pending&limit=100`,
    );

    for (const invitation of rows(listed)) {
      if (invitation.email_address.toLowerCase() !== emailAddress.toLowerCase()) {
        continue;
      }

      const ticket = ticketFrom(invitation.url);

      if (ticket === null) {
        throw new Error(`Clerk's invitation ${invitation.id} carried no accept ticket`);
      }

      found.push({
        id: invitation.id,
        organizationId: invitation.organization_id,
        emailAddress: invitation.email_address,
        role: invitation.role,
        ticket,
      });
    }
  }

  return found;
}

/**
 * The ticket out of Clerk's accept URL.
 *
 * The same reading `./clerk-session.ts` takes of an actor token's URL: the
 * parameter is the contract, and the URL around it is Clerk's presentation.
 * Handing it to *our* `/sign-up` as `__clerk_ticket` is what makes the
 * invitee's account get created on the municipality's own origin, which is
 * where §56.1 wants them to end up.
 */
function ticketFrom(url: string | null): string | null {
  const match = url === null ? null : /[?&]ticket=([A-Za-z0-9._-]+)/.exec(url);

  return match?.[1] ?? null;
}

/**
 * Whether the development instance's bot protection is on.
 *
 * The one thing that decides whether this journey can run at all. Clerk
 * renders an interactive Cloudflare challenge on `<SignUp/>` when it is, and a
 * test cannot solve one — Clerk's testing token does not help either, it
 * leaves `captcha_bypass` false on `/v1/client`. So the spec asks the instance
 * and steps aside rather than failing, which is the same shape
 * `clerkSessionConfig` uses for an absent credential: what needs something
 * declares it and skips when it is not there.
 *
 * Read through the CLI's own `config pull`, so the value is the instance's and
 * not a second copy of it in an environment variable that could disagree.
 */
export async function botProtectionEnabled(): Promise<boolean> {
  const config = await clerkCli<{
    auth_attack_protection?: { bot_protection?: { captcha_enabled?: boolean } };
  }>(["config", "pull"]);

  return config.auth_attack_protection?.bot_protection?.captcha_enabled !== false;
}

/** Leaves the organization as the run found it. */
export async function revokeInvitation(invitation: PendingInvitation): Promise<void> {
  await clerkApi(
    `/organizations/${invitation.organizationId}/invitations/${invitation.id}/revoke`,
    "POST",
  );
}

/**
 * The Clerk user behind an address, or `null` before the invitee has accepted.
 *
 * The run needs their id for one thing: impersonating them on *another*
 * municipality's hostname, so the refusal an unassigned member meets can be
 * compared against the refusal the same person meets where they are a member
 * of nothing at all.
 */
export async function findInvitee(emailAddress: string): Promise<string | null> {
  const listed = await clerkApi<Listed<{ id: string }>>(
    `/users?email_address=${encodeURIComponent(emailAddress)}&limit=10`,
  );

  return rows(listed)[0]?.id ?? null;
}

/**
 * Deletes the account the run created, if it got as far as creating one.
 *
 * Idempotent and quiet: a run that failed before the invitee accepted has
 * nobody to delete, and a cleanup that threw would replace the real failure
 * with its own.
 */
export async function deleteInvitee(emailAddress: string): Promise<void> {
  const listed = await clerkApi<Listed<{ id: string }>>(
    `/users?email_address=${encodeURIComponent(emailAddress)}&limit=10`,
  );

  for (const user of rows(listed)) {
    await clerkApi(`/users/${user.id}`, "DELETE");
  }
}
