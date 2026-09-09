/**
 * The closed set of flags the platform knows (PRD §88), and what each one
 * declares about itself.
 *
 * A registry rather than free-form keys because §35's failsafe needs something
 * to fail safe *to*: an evaluation for a key nobody declared has no default to
 * fall back on, and a typo in a call site would otherwise be a silently absent
 * feature instead of a compile error. `FeatureFlagKey` is derived from this
 * table, so the key set and the type cannot drift.
 *
 * Pure data with no database import, so a client component may name a flag
 * without pulling the repository into the browser bundle
 * (CODING_STANDARDS 6.6).
 */

/**
 * What a flag declares. `defaultEnabled` is typed `false` rather than
 * `boolean`: CODING_STANDARDS 5.2 gives every flag a safe default of `false`,
 * and a definition that tried to ship an on-by-default capability should not
 * type-check. A capability that is genuinely core stops being a flag.
 */
export type FeatureFlagDefinition = {
  readonly key: FeatureFlagKey;
  readonly description: string;
  readonly defaultEnabled: false;
  /**
   * Whether a municipal administrator may write this flag for their own
   * tenant (§36).
   *
   * A property of the definition, not a check at a call site: §36 draws the
   * line between "selected municipality-level features" and system-level flags
   * that stay platform controlled, and that line belongs to the flag rather
   * than to whichever route happens to be writing it. It says who may *write*
   * the flag and nothing about who may use the feature — a flag is never an
   * authorization check (CODING_STANDARDS 1.5).
   */
  readonly delegable: boolean;
};

/**
 * §88's five keys, in the PRD's vocabulary (CODING_STANDARDS 9.3). The tuple
 * is what closes the set; the definitions below are indexed by it, so adding a
 * key here without defining it fails to compile and vice versa.
 */
export const FEATURE_FLAG_KEYS = [
  "resident_registry",
  "advanced_reports",
  "bulk_import",
  "new_dashboard",
  "household_registry",
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export const FEATURE_FLAGS: Readonly<Record<FeatureFlagKey, FeatureFlagDefinition>> = {
  /**
   * Not delegable: §88 calls the resident registry a core capability rather
   * than something ordinary users can disable, so a municipal administrator
   * turning it off would take the platform's primary function away from their
   * own staff. It is still a flag, and still defaults off, because the module
   * does not exist yet.
   */
  resident_registry: {
    key: "resident_registry",
    description: "The resident registry module (§38).",
    defaultEnabled: false,
    delegable: false,
  },
  /**
   * Delegable: reporting depth is a municipality's own operational choice
   * (§36's "selected municipality-level features"), and enabling it changes
   * what that tenant's staff see and nothing platform-wide.
   */
  advanced_reports: {
    key: "advanced_reports",
    description: "Cross-barangay analytics beyond the standard reports (§52).",
    defaultEnabled: false,
    delegable: true,
  },
  /** Delegable for the same reason: a tenant decides whether it bulk-loads. */
  bulk_import: {
    key: "bulk_import",
    description: "Spreadsheet import of resident records (§49).",
    defaultEnabled: false,
    delegable: true,
  },
  /**
   * Not delegable: a redesign is a platform rollout, and §29's controlled
   * release only works if the platform decides which tenants are in it.
   */
  new_dashboard: {
    key: "new_dashboard",
    description: "The redesigned dashboard, released tenant by tenant (§29).",
    defaultEnabled: false,
    delegable: false,
  },
  /**
   * Not delegable: §29 uses this flag as its worked example of a
   * platform-driven controlled release, and the module is unfinished, so a
   * tenant enabling it for itself would be opting into incomplete software.
   */
  household_registry: {
    key: "household_registry",
    description: "Household grouping of residents, in controlled release (§29).",
    defaultEnabled: false,
    delegable: false,
  },
};

/** Every declared flag, in §88's order. */
export const FEATURE_FLAG_DEFINITIONS: readonly FeatureFlagDefinition[] =
  FEATURE_FLAG_KEYS.map((key) => FEATURE_FLAGS[key]);

/**
 * Whether a string is a declared key. Returns a boolean rather than throwing
 * because an undeclared key is an expected condition — a stale row, an old
 * client, a hand-written request — and not an exception
 * (CODING_STANDARDS 2.1). The caller then applies §35's failsafe default.
 */
export function isFeatureFlagKey(value: string): value is FeatureFlagKey {
  return Object.hasOwn(FEATURE_FLAGS, value);
}

/** The declaration for a key, or `null` when the platform declares none. */
export function featureFlagDefinition(value: string): FeatureFlagDefinition | null {
  return isFeatureFlagKey(value) ? FEATURE_FLAGS[value] : null;
}
