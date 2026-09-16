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
