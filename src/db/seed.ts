import type { SchemaDatabase } from "./client";
import { type NewSystemSetting, systemSettings } from "./schema";

/**
 * Platform defaults for `system_settings`. Only PRD §40's classification
 * thresholds live here so far; each later phase appends its own rows, and the
 * command stays the single entry point for bootstrapping a database.
 *
 * These duplicate `RESIDENT_MINOR_MAX_AGE` / `RESIDENT_SENIOR_MIN_AGE` in
 * `serverEnv()` on purpose, and the row wins: the env vars configure the app
 * before a database exists, while Phase 6 reads the row and layers
 * per-municipality overrides on it. The env vars retire when it does.
 */
export const PLATFORM_SETTINGS: readonly NewSystemSetting[] = [
  {
    key: "resident.minor_max_age",
    value: 17,
    description: "Oldest age still classified as a minor (PRD §40).",
  },
  {
    key: "resident.senior_min_age",
    value: 60,
    description: "Youngest age classified as a senior citizen (PRD §40).",
  },
];

export type SeedCounts = {
  inserted: number;
  unchanged: number;
};

export type SeedResult = {
  systemSettings: SeedCounts;
};

/**
 * Idempotent: a key already present is left exactly as it is rather than reset
 * to its default. Settings are administrator-editable, so re-running the seed
 * on a live database must not silently revert a deliberate change.
 */
export async function seed(db: SchemaDatabase): Promise<SeedResult> {
  const inserted = await db
    .insert(systemSettings)
    .values([...PLATFORM_SETTINGS])
    .onConflictDoNothing({ target: systemSettings.key })
    .returning({ key: systemSettings.key });

  return {
    systemSettings: {
      inserted: inserted.length,
      unchanged: PLATFORM_SETTINGS.length - inserted.length,
    },
  };
}
