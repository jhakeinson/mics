import { execFile } from "node:child_process";

/**
 * The one way the browser suite talks to Clerk: the authenticated `clerk` CLI
 * (AGENTS.md).
 *
 * Extracted from `./clerk-invitation.ts` when `./clerk-session.ts` needed a
 * user lookup of its own, because the subtlety below is worth having once
 * rather than twice — and because a second copy would be the copy that forgot
 * to close stdin.
 *
 * Nothing here reads `CLERK_SECRET_KEY`. Every call is a development-instance
 * operation performed by the operator's own CLI session, which is what keeps
 * the suite secretless the way `.github/workflows/e2e.yml` requires
 * (CODING_STANDARDS 3.3).
 */

/** Long enough for a round trip to Clerk, short enough to fail as a hang. */
const CLI_TIMEOUT_MS = 30_000;

/**
 * One `clerk` invocation, parsed as JSON.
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
 * safely for `clerk impersonate`, which reads no stdin.
 */
export function clerkCli<T>(args: readonly string[]): Promise<T> {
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

export function clerkApi<T>(path: string, method?: "DELETE" | "POST"): Promise<T> {
  return clerkCli<T>([
    "api",
    path,
    // `-d "{}"` for every write: Clerk's API refuses a POST with no content
    // type, and the CLI only sets one when it has a body to send.
    ...(method ? ["-X", method, "--yes", ...(method === "POST" ? ["-d", "{}"] : [])] : []),
  ]);
}

/**
 * Clerk's Backend API answers a list in two shapes — `{ data }` for the
 * paginated endpoints and a bare array for `GET /users` — so the harness
 * normalizes rather than assuming one.
 */
export type Listed<T> = { data: T[] } | T[];

export function rows<T>(listed: Listed<T>): T[] {
  return Array.isArray(listed) ? listed : listed.data;
}

/**
 * The Clerk users holding an address, however many that is.
 *
 * Plural deliberately, because the callers' questions differ: an *invitee*
 * either exists or does not, and the run's own administrator must be exactly
 * one account or the run does not know who it is impersonating. Returning the
 * list lets each say so in its own words.
 */
export async function usersWithEmail(emailAddress: string): Promise<{ id: string }[]> {
  const listed = await clerkApi<Listed<{ id: string }>>(
    `/users?email_address=${encodeURIComponent(emailAddress)}&limit=10`,
  );

  return rows(listed);
}
