import type { z } from "zod";

import type { SystemSettingRecord } from "./repository";

/**
 * Which of the two stored layers decided a key, and the folding that decides
 * it (PRD §29, §40, §58; #75, #76, #98).
 *
 * This is the table's shape and not any key's meaning, which is why it is here
 * rather than in the modules that own the keys: `system_settings` holds at most
 * one row per municipality and one row belonging to none, and *the tenant's own
 * wins* is true of every key there will ever be. What stays with the key's
 * owner is the schema handed in — the settings module still interprets
 * nothing, and cannot, because the only thing it knows about a value is that
 * something else was willing to parse it.
 *
 * The layer *behind* both rows is the caller's too, and differs: §40's
 * thresholds fall through to the environment, §42's scoring to the numbers
 * compiled in. So this answers `null` for "no row decided it" rather than
 * inventing a default, and the caller names its own last layer.
 */

/** The two layers a stored row can be (§29's shape, applied to settings). */
export type SettingLayer = "MUNICIPALITY" | "PLATFORM";

/** One key's value as a row decided it, with which row that was. */
export type DecidedSetting<Value> = {
  readonly value: Value;
  readonly layer: SettingLayer;
};

/**
 * The deciding row for one key, taking the tenant's own over the platform's,
 * and ignoring a row whose value the key's own schema refuses.
 *
 * The rows arrive platform-first from `listApplicableSettings`, so the last
 * usable one wins — which is why this takes the whole result set rather than a
 * row, and why a caller resolving several keys does it from one query.
 *
 * A malformed value is skipped rather than thrown on. These resolutions are on
 * the read path of every resident and on the write path of every registration,
 * and one bad row must not take a municipality's registry down: it falls
 * through to the layer behind it, which is the same behaviour as having
 * written no row at all. What it returns beside the value is the scopes it
 * refused, for the caller to log — silently ignoring a row somebody
 * deliberately wrote is the half of this that would be a defect.
 */
export function decideSetting<Value>(
  rows: readonly SystemSettingRecord[],
  key: string,
  schema: z.ZodType<Value>,
): { decided: DecidedSetting<Value> | null; rejected: string[] } {
  let decided: DecidedSetting<Value> | null = null;
  const rejected: string[] = [];

  for (const row of rows) {
    if (row.key !== key) {
      continue;
    }

    const parsed = schema.safeParse(row.value);

    if (parsed.success) {
      decided = {
        value: parsed.data,
        layer: row.municipalityId === null ? "PLATFORM" : "MUNICIPALITY",
      };
    } else {
      rejected.push(row.municipalityId === null ? `${key} (platform)` : key);
    }
  }

  return { decided, rejected };
}
