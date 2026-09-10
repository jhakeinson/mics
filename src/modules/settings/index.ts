/**
 * The settings module's public surface (PRD §40, §58; #75).
 *
 * A module of its own rather than a file inside `@/modules/residents`, because
 * `system_settings` is not the registry's table: §40's classification
 * thresholds are the first keys to be read per municipality, and each later
 * phase adds its own. What stays out of here is the *interpretation* of a key,
 * which belongs to the feature that owns it — `resident.minor_max_age` is
 * parsed by `src/modules/residents/thresholds.ts`, so a key's valid values are
 * declared once, beside the code that acts on them.
 *
 * #76 adds the write half — a municipal administrator setting their own
 * municipality's thresholds — and it goes here, beside the read, under the
 * same tenant predicate.
 */
export {
  listApplicableSettings,
  type SystemSettingRecord,
} from "./repository";
