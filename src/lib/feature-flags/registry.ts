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
 * What a flag declares, for the one key `K` it is declared under. The type
 * parameter is what stops `advanced_reports: { key: "bulk_import" }` from
 * compiling — without it the registry could contradict its own index, and a
 * misspelling would be a failing test rather than the compile error §35 wants.
 *
 * `defaultEnabled` is typed `false` rather than `boolean`:
 * CODING_STANDARDS 5.2 gives every flag a safe default of `false`, and a
 * definition that tried to ship an on-by-default capability should not
 * type-check. A capability that is genuinely core stops being a flag.
 */
export type FeatureFlagDefinition<K extends FeatureFlagKey = FeatureFlagKey> = {
  readonly key: K;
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
 * §88's keys, in the PRD's vocabulary (CODING_STANDARDS 9.3). The tuple is
 * what closes the set; the definitions below are indexed by it, so a key here
 * with no definition fails to compile and vice versa.
 */
export const FEATURE_FLAG_KEYS = [
  "resident_registry",
  "advanced_reports",
  "bulk_import",
  "new_dashboard",
  "household_registry",
  "duplicate_detection",
  "dashboard",
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export const FEATURE_FLAGS: {
  readonly [K in FeatureFlagKey]: FeatureFlagDefinition<K>;
} = {
  /**
   * Not delegable: §88 calls the resident registry a core capability rather
   * than something ordinary users can disable, so a municipal administrator
   * turning it off would take the platform's primary function away from their
   * own staff. It is still a flag, and still defaults off, because the module
   * does not exist yet.
   */
  resident_registry: {
    key: "resident_registry",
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
    defaultEnabled: false,
    delegable: true,
  },
  /** Delegable for the same reason: a tenant decides whether it bulk-loads. */
  bulk_import: {
    key: "bulk_import",
    defaultEnabled: false,
    delegable: true,
  },
  /**
   * Not delegable: a redesign is a platform rollout, and §29's controlled
   * release only works if the platform decides which tenants are in it.
   */
  new_dashboard: {
    key: "new_dashboard",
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
    defaultEnabled: false,
    delegable: false,
  },
  /**
   * Delegable: whether the registry interrupts a clerk with a possible
   * duplicate before a record is saved is an operational choice about how a
   * municipality's own staff work — §36's "selected municipality-level
   * features" exactly. A tenant that has just imported a backlog may want it
   * loud, and one whose barangays are still keying in paper records may not;
   * neither decision affects another tenant or the platform.
   *
   * It grants nothing, like every key here (§33, CODING_STANDARDS 1.5): with
   * it on or off, an actor who does not hold `org:resident:create` is refused
   * a registration identically. What it decides is whether the registration
   * runs §42's matching at all — with it off a record saves exactly as it did
   * before #92, which is why the capability is *absent* rather than disabled.
   * `src/modules/duplicates/capability.ts` is where that is argued at length.
   */
  duplicate_detection: {
    key: "duplicate_detection",
    defaultEnabled: false,
    delegable: true,
  },
  /**
   * Not delegable: §29's controlled release is the platform deciding which
   * tenants are in it, and §48's dashboard is the surface that release is
   * about. A municipality switching itself on would be adopting a set of
   * figures whose widgets the platform is still adding — #116 ships one of
   * nine — so the rollout stays where §36 puts a system-level flag.
   *
   * **Its own key, and deliberately not `new_dashboard`.** That one is
   * declared to mean a *redesign*, and §29 uses it as the worked example of a
   * platform-driven controlled release. This is the first dashboard rather
   * than a second one: reusing the key would quietly redefine that example and
   * leave nothing to name the redesign when there is one.
   *
   * It grants nothing, like every key here (§33, CODING_STANDARDS 1.5). With
   * it on, `GET /api/dashboard/*` still refuses an actor who does not hold
   * `org:report:read`, and that 403 is what proves it — see
   * `src/app/api/dashboard/authorize.ts`. What it decides is whether the
   * municipality has a dashboard *at all*: without it the page is a 404 and
   * every widget endpoint answers as though it were not there, which is
   * *absent* rather than empty or greyed out (§63).
   */
  dashboard: {
    key: "dashboard",
    defaultEnabled: false,
    delegable: false,
  },
};

/**
 * Whether a string is a declared key. Returns a boolean rather than throwing
 * because an undeclared key is an expected condition — a stale row, an old
 * client, a hand-written request — and not an exception
 * (CODING_STANDARDS 2.1). The caller then applies §35's failsafe default.
 */
export function isFeatureFlagKey(value: string): value is FeatureFlagKey {
  return Object.hasOwn(FEATURE_FLAGS, value);
}

/**
 * The keys a municipal administrator may write for their own municipality
 * (§36), read out of the definitions at call time.
 *
 * A function rather than a derived constant, and derived rather than restated:
 * §36's line between "selected municipality-level features" and the
 * system-level flags that stay platform controlled belongs to the flag, so
 * making a capability delegable is an edit to its definition above and to
 * nothing else. A second list here — or a snapshot taken when this module
 * first loaded — would be a place for that edit to fail to arrive, and the
 * delegated surface would keep hiding a flag the registry had already opened.
 */
export function delegableFeatureFlagKeys(): FeatureFlagKey[] {
  return FEATURE_FLAG_KEYS.filter((key) => FEATURE_FLAGS[key].delegable);
}

/**
 * Whether a string is a declared key a tenant may write for itself.
 *
 * One predicate for both halves of the question on purpose: the delegated
 * surface owes a caller naming `new_dashboard` and a caller naming
 * `nwe_dashbaord` the same answer, and a call site that checked the two
 * separately would eventually report them differently and disclose which
 * platform-controlled flags exist (CODING_STANDARDS 7.2).
 */
export function isDelegableFeatureFlag(value: string): value is FeatureFlagKey {
  return isFeatureFlagKey(value) && FEATURE_FLAGS[value].delegable;
}
