import { serverEnv } from "@/lib/env";
import { requestLogger } from "@/lib/logging/server";
import { selectDomainRegistrar, type DomainRegistrar } from "@/modules/domains";

/**
 * This deployment's hosting provider, resolved at the route (PRD §8.3, §12,
 * §87; ticket #139, criteria 1–3).
 *
 * Here for the reason `dnsTargets` is here: the route layer is the one that
 * reads the environment and decides what talks to the outside world (ADR-0002),
 * and `selectDomainRegistrar` stays a pure function of its arguments so a test
 * drives all three of its answers without an environment.
 *
 * In a sibling file rather than inside the verify handler because **#140 needs
 * the same registrar**. Its scheduled sweep retries the provider call alone,
 * against the same credentials and with the same production refusal, and two
 * spellings of "which provider is this deployment's" is how a cron job ends up
 * activating domains a request would have refused to.
 *
 * The three answers and why the middle one exists are argued on
 * `selectDomainRegistrar`; the short version is that credentials decide, and
 * only in production is their absence fatal — which is what lets a worktree and
 * the nightly browser run, neither of which holds a secret, exercise the whole
 * path (#142).
 */
export async function domainRegistrar(): Promise<DomainRegistrar> {
  const env = serverEnv();

  return selectDomainRegistrar(
    {
      // `VERCEL_ENV`, not `NODE_ENV`: the latter is `production` for every
      // `next start`, including the e2e workflow's, which holds no secret and
      // must take the no-op path. The argument is on the schema field.
      isProduction: env.VERCEL_ENV === "production",
      apiToken: env.VERCEL_API_TOKEN,
      projectId: env.VERCEL_PROJECT_ID,
      teamId: env.VERCEL_TEAM_ID,
    },
    await requestLogger(),
  );
}
