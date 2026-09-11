/**
 * The settings module's public surface (PRD §40, §58; #75, #76).
 *
 * A module of its own rather than a file inside `@/modules/residents`, because
 * `system_settings` is not the registry's table: §40's classification
 * thresholds are the first keys to be read per municipality, and each later
 * phase adds its own. What stays out of here is the *interpretation* of a key,
 * which belongs to the feature that owns it — `resident.minor_max_age` is
 * parsed by `src/modules/residents/thresholds.ts` and written by
 * `src/modules/residents/threshold-administration.ts`, so a key's valid values
 * are declared once, beside the code that acts on them.
 *
 * #98 added `decideSetting` on the same principle from the other side: which
 * of the two stored layers answered for a key is a property of the table —
 * one row per municipality, one belonging to none, the tenant's own winning —
 * and the schema it folds the rows through is the key owner's, handed in. This
 * module still interprets nothing.
 *
 * #76 added the write half, and it is here for the same reason the read is:
 * the tenant predicate and the write lock are properties of the table rather
 * than of any key, so a later phase configuring its own setting inherits both
 * without touching this module. What #76 did *not* put here is what a
 * threshold is — that stayed with §40.
 */
export {
  decideSetting,
  type DecidedSetting,
  type SettingLayer,
} from "./resolution";
export {
  listApplicableSettings,
  lockTenantSettings,
  updateTenantSetting,
  type SystemSettingRecord,
  type TenantSettingSeed,
} from "./repository";
