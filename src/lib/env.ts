import { z } from "zod";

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
  // `.env.example` ships this blank, and a blank value means the same thing as
  // an unset one: webhooks are not configured yet (PRD §16.3). Without the
  // transform, `min(1)` rejects the blank and nothing can read the env at all.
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

  FEATURE_FLAG_ENVIRONMENT: z
    .enum(["development", "test", "preview", "production"])
    .default("development"),
  FEATURE_FLAG_CACHE_TTL_MS: z.coerce.number().int().min(0).default(30_000),
  // PRD §35: unknown or unresolvable flags must not accidentally activate.
  FEATURE_FLAG_FAILSAFE_DEFAULT: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),

  // PRD §40: classification thresholds are configuration, not constants.
  RESIDENT_MINOR_MAX_AGE: z.coerce.number().int().min(0).default(17),
  RESIDENT_SENIOR_MIN_AGE: z.coerce.number().int().min(0).default(60),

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
