import { z } from "zod";

import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { LOG_LEVELS } from "@/lib/logging/logger";
import { DEFAULT_ROOT_DOMAIN } from "@/lib/tenant/hostname";

/**
 * Server-side environment schema. Import this instead of reading
 * `process.env` directly so a misconfigured deployment fails at boot rather
 * than at the first request.
 */
const serverSchema = z.object({
  DATABASE_URL: z.string().url(),
  DATABASE_URL_UNPOOLED: z.string().url(),

  CLERK_SECRET_KEY: z.string().min(1),
  // The Svix signing secret the membership webhook verifies against — the
  // whole authorization for the mirror's only writer (PRD §16.3, #58).
  //
  // Optional and blank-tolerant, because the tracked templates ship it blank
  // (CODING_STANDARDS 3.2) and a blank value means the same thing as an unset
  // one: webhooks are not configured in this deployment. Without the transform,
  // `min(1)` rejects the blank and nothing can read the env at all. The route
  // reports an absent secret as a fault of ours rather than as a rejected
  // signature — see `verifyClerkWebhook`.
  CLERK_WEBHOOK_SIGNING_SECRET: z
    .string()
    .optional()
    .transform((value) => value || undefined),

  // The root domain platform subdomains hang off (PRD §8.2). The default is
  // shared with `src/proxy.ts`, which reads the variable from `process.env`
  // under CODING_STANDARDS 3.1's one exception, so the two cannot disagree.
  NEXT_PUBLIC_ROOT_DOMAIN: z.string().min(1).default(DEFAULT_ROOT_DOMAIN),

  // Hostnames that are the platform itself rather than a tenant (PRD §8.1).
  PLATFORM_HOSTNAMES: z
    .string()
    .default("localhost:3000")
    .transform((value) =>
      value
        .split(",")
        .map((hostname) => hostname.trim().toLowerCase())
        .filter(Boolean),
    ),

  // Vercel Blob's read-write token, which the branding asset upload puts a
  // logo and a favicon through (§17, #41). Optional and blank-tolerant for the
  // same reason as the webhook secret above: the tracked templates ship blank
  // values (CODING_STANDARDS 3.2), and neither Vitest project nor a
  // no-secrets CI job has a real one — so an absent token means "uploads are
  // not configured here", which the route reports rather than discovering as a
  // failed request to blob storage.
  BLOB_READ_WRITE_TOKEN: z
    .string()
    .optional()
    .transform((value) => value || undefined),

  // The same list the `feature_flags.environment` column allows, so a
  // deployment cannot declare an environment no row can be written for (§28).
  FEATURE_FLAG_ENVIRONMENT: z.enum(FEATURE_FLAG_ENVIRONMENTS).default("development"),
  FEATURE_FLAG_CACHE_TTL_MS: z.coerce.number().int().min(0).default(30_000),
  // PRD §35: unknown or unresolvable flags must not accidentally activate.
  FEATURE_FLAG_FAILSAFE_DEFAULT: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),

  // PRD §40: classification thresholds are configuration, not constants.
  RESIDENT_MINOR_MAX_AGE: z.coerce.number().int().min(0).default(17),
  RESIDENT_SENIOR_MIN_AGE: z.coerce.number().int().min(0).default(60),

  // Where a municipality's own hostname is pointed, for the DNS instructions
  // §87's registration hands its IT team (#137, story 2).
  //
  // Configuration rather than constants because Vercel's documentation says
  // they are per project, not universal: "Always use the value shown in your
  // project's domain card. Newer projects draw a value from a pool of anycast
  // IPs … so your card may show a different address such as `216.198.79.1`"
  // (https://vercel.com/kb/guide/a-record-and-caa-with-vercel), and "Each
  // project has a unique CNAME record e.g. `d1d4fc829fe7bc7c.vercel-dns-017.com`"
  // (https://vercel.com/docs/domains/working-with-domains/add-a-domain).
  //
  // Optional and blank-tolerant, the idiom `CLERK_WEBHOOK_SIGNING_SECRET` uses
  // and for the same reason: the tracked templates ship them blank
  // (CODING_STANDARDS 3.2), and `.default()` only fires for an *absent* key, so
  // without the transform a copied template would fail `min(1)` and nothing
  // could read the environment at all.
  //
  // The fallback is `DEFAULT_DNS_TARGETS` in `@/modules/domains`, applied where
  // the instructions are built rather than here — this file is `@/lib` and does
  // not reach into a module for a constant.
  VERCEL_DNS_APEX_IP: z
    .string()
    .optional()
    .transform((value) => value || undefined),
  VERCEL_DNS_CNAME_TARGET: z
    .string()
    .optional()
    .transform((value) => value || undefined),

  // Which deployment this process is, and the one thing #139's provider
  // boundary turns on: in production an absent credential is a loud failure
  // and no domain is activated, and outside it the same absence selects a
  // provider that activates the row without calling anybody.
  //
  // **`VERCEL_ENV` rather than `NODE_ENV`, deliberately.** Vercel sets this
  // itself to `production | preview | development`
  // (https://vercel.com/docs/environment-variables/system-environment-variables),
  // so a real production deployment says so without anybody remembering to.
  // `NODE_ENV` cannot do this job: it is `production` for *every* `next start`,
  // including `.github/workflows/e2e.yml`, which builds the production output
  // and browses it with placeholder Clerk keys and no secrets at all. Reading
  // that run as production would make its first activation a loud failure
  // instead of the no-op path #139's third criterion and #142 both require.
  //
  // Blank-tolerant through `preprocess` rather than the `.transform` idiom the
  // credentials below use, because this one has a *default* rather than being
  // optional: an empty value in a copied template must reach `default()`, which
  // only fires for an absent key. Defaulting to `development` is the safe
  // direction — a deployment that forgot to declare itself gets the provider
  // that touches nothing, not the one that needs a credential.
  VERCEL_ENV: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(["production", "preview", "development"]).default("development"),
  ),

  // The credentials #139 registers a verified hostname with (§8.3, §12, §87).
  //
  // Optional and blank-tolerant, the idiom `CLERK_WEBHOOK_SIGNING_SECRET` and
  // `VERCEL_DNS_APEX_IP` use, and for a reason worth stating rather than
  // inheriting: making them *required* would be the wrong loud failure.
  // `serverEnv()` throws for the whole process, and it is read by paths that
  // have nothing to do with domains — a production deployment missing a
  // provider token would stop answering requests it can serve perfectly well.
  // So the schema tolerates their absence and `selectDomainRegistrar` is where
  // production refuses: the failure is scoped to the one operation that cannot
  // be performed, and the operator reads the reason out of the log (§85,
  // CODING_STANDARDS 7.1).
  //
  // `VERCEL_TEAM_ID` is optional in the stronger sense: Vercel's project
  // endpoints take `teamId` as a *query* parameter and a personal-account
  // project has none
  // (https://vercel.com/docs/rest-api/projects/add-a-domain-to-a-project), so
  // an absent value is a deployment shape rather than a misconfiguration and
  // is never part of what production demands.
  VERCEL_API_TOKEN: z
    .string()
    .optional()
    .transform((value) => value || undefined),
  VERCEL_PROJECT_ID: z
    .string()
    .optional()
    .transform((value) => value || undefined),
  VERCEL_TEAM_ID: z
    .string()
    .optional()
    .transform((value) => value || undefined),

  // The shared secret Vercel sends when it invokes a cron job, and the whole
  // authorization for the scheduled re-check endpoint (§87, #140).
  //
  // Vercel sends it *itself*, as `Authorization: Bearer <CRON_SECRET>`, for
  // every cron invocation of a project that declares the variable
  // (https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs) —
  // so this is not a header we choose but one we have to match, and
  // `requireCronSecret` matches exactly that shape.
  //
  // Optional and blank-tolerant, the idiom `CLERK_WEBHOOK_SIGNING_SECRET` uses
  // and for the same two reasons: the tracked templates ship it blank
  // (CODING_STANDARDS 3.2), and making it required would be the wrong loud
  // failure — `serverEnv()` throws for the whole process, so a deployment
  // missing it would stop answering requests it can serve perfectly well.
  // The refusal is scoped to the one endpoint that cannot be authorized
  // instead, and an *absent* secret is reported there as a fault of ours rather
  // than as a rejected caller (`requireCronSecret`).
  CRON_SECRET: z
    .string()
    .optional()
    .transform((value) => value || undefined),

  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
});

export type ServerEnv = z.infer<typeof serverSchema>;

let cached: ServerEnv | undefined;

export function serverEnv(): ServerEnv {
  if (!cached) {
    const parsed = serverSchema.safeParse(process.env);

    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
        .join("\n");
      throw new Error(`Invalid environment configuration:\n${issues}`);
    }

    cached = parsed.data;
  }

  return cached;
}
