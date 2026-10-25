import type { OrganizationRole } from "@/lib/auth/scope";
import type { OrganizationPermission } from "@/lib/authorization/permissions";
import { DUPLICATE_SIGNALS } from "@/modules/duplicates/contract";
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";
import type { ResidentField } from "@/modules/residents/contract";

/**
 * What an audit row's diff says, in the words the reader of the trail uses
 * (PRD §46, §73; #104).
 *
 * `previous_values`, `new_values` and `changed_fields` are written by twelve
 * modules in the database's vocabulary — `dateOfBirth`, `psgcCode`,
 * `mobileNumberRecorded` — because that is what a diff of a record is. This
 * file is the one place that vocabulary is translated, and it is the only
 * thing between those columns and a screen: a reader is never shown a column
 * name, and a value is never shown in the shape jsonb happened to store it.
 *
 * **A contract file, deliberately** (CODING_STANDARDS 6.6). §46's history
 * view, its filters and its entry detail (#105–#108) are `"use client"` code
 * that has to name these shapes, and `@/modules/audit` re-exports the
 * repository and the database with it. Nothing here imports drizzle, the
 * schema or the database client; the two module imports below are other
 * modules' `contract.ts` files, which are pure for the same reason.
 *
 * **The map is closed and total.** `AUDIT_ENTITY_TYPES` and `AUDIT_ACTIONS`
 * are tuples, and the two maps below are indexed by them — the pattern
 * `FEATURE_FLAG_KEYS` uses in `@/lib/feature-flags/registry` — so an entity or
 * an action named in a tuple with no presentation fails to compile and vice
 * versa. What the compiler cannot see is a *thirteenth* module starting to write
 * a type nobody added to the tuple, so
 * `tests/unit/audit-presentation-coverage.test.ts` reads the constants the
 * modules actually declare and fails when one of them has no label here. The
 * two together are #104's "adding one without a label fails a test rather than
 * reaching a reader".
 */

/* -------------------------------------------------------------------------
 * The closed sets
 * ---------------------------------------------------------------------- */

/**
 * Every entity type §46's writers file an event against, in the PRD's
 * vocabulary (CODING_STANDARDS 9.3).
 *
 * The tuple is what closes the set; `AUDIT_ENTITIES` below is indexed by it.
 * Each member is the value of an exported `*_ENTITY_TYPE` constant in the
 * module that writes it — the coverage test is what pins that correspondence,
 * because the constants live in twelve modules and importing them here would
 * pull twelve repositories into a file the browser reads.
 */
export const AUDIT_ENTITY_TYPES = [
  "resident",
  "barangay",
  "user",
  "user_invitation",
  "branding",
  "municipality_domain",
  "feature_flag",
  "municipality",
  "duplicate_candidate",
  "duplicate_scoring",
  "classification_thresholds",
  /**
   * §54's data releases — a file of the register leaving the platform (§64,
   * §46; #132).
   *
   * A twelfth type rather than filing an export against `resident`, and the
   * reason is what a reader of the trail asks. An export has **no single row
   * behind it**: `entity_id` is null, which is the null `writeAuditLog` has
   * always named "a bulk import, a report export". Filed against `resident` it
   * would sit inside §46's resident history and inside the `resident` filter,
   * so somebody asking "what happened to the people on my register" would be
   * answered with events that happened to *nobody* — and a resident's own page
   * would have to exclude it by hand.
   *
   * It is also the type that generalises. #133 exports the audit trail itself,
   * which is not a resident at all; it adds `audit_trail.exported` against
   * this same type and nothing else. One entity type, one action per exported
   * subject, which is why the subject is on the action and not here.
   */
  "report_export",
] as const;

export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

/**
 * Every §37 event the application appends, likewise.
 *
 * The names are `<subject>.<verb>` and the subject is *usually* the entity
 * type, but not always, which is why the two sets are separate tuples rather
 * than one derived from the other: `user.invited` is filed against
 * `user_invitation`, because the invitation is what exists at that moment and
 * the user does not. Each action's own entity type is on its presentation
 * below, so a filter can offer the right actions for a chosen entity without
 * parsing the string (#107).
 */
export const AUDIT_ACTIONS = [
  "resident.created",
  "resident.updated",
  "resident.archived",
  "resident.restored",
  "resident.merged",
  "barangay.created",
  "barangay.updated",
  "barangay.deactivated",
  "barangay.reactivated",
  "user.assigned",
  "user.deactivated",
  "user.reactivated",
  "user.invited",
  "user_invitation.scope_dropped",
  "branding.updated",
  "municipality_domain.assigned",
  "municipality_domain.registered",
  "municipality_domain.verified",
  "municipality_domain.verification_failed",
  "municipality_domain.activated",
  "municipality_domain.activation_failed",
  "municipality_domain.made_primary",
  "municipality_domain.removed",
  "municipality_domain.verification_abandoned",
  "municipality_domain.activation_abandoned",
  "feature_flag.created",
  "feature_flag.updated",
  "feature_flag.enabled",
  "feature_flag.disabled",
  "municipality.created",
  "municipality.activated",
  "municipality.updated",
  "municipality.archived",
  "duplicate_candidate.reviewed",
  "duplicate_scoring.updated",
  "classification_thresholds.updated",
  /**
   * The subject is `resident` and the entity type is `report_export`, which is
   * the `user.invited` shape: the file is of residents, and the thing that
   * exists at that moment is the release rather than any one of them.
   */
  "resident.exported",
  /**
   * §46's own trail leaving the platform as a file (§46, §54, §64; #133).
   *
   * The second action against `report_export` and the one that proves the type
   * generalises: the subject is the trail rather than a resident, so it is a
   * different §37 event with its own count and its own filters, filed against
   * the same entity type and written through the same `recordReportExport`.
   *
   * It is an `audit_logs` row *about* `audit_logs`, which is not circular in
   * any way that matters: the trail is append-only, and reading it appends
   * exactly one entry that a later reader can see for what it is.
   */
  "audit_trail.exported",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/* -------------------------------------------------------------------------
 * What a field declares about itself
 * ---------------------------------------------------------------------- */

/**
 * How a stored value is turned into something a person reads.
 *
 * Declared by the field rather than sniffed from the value, and that is the
 * decision #104 asks for. The values come back out of `jsonb`, where a `date`
 * column is the string `"1990-04-02"`, a boolean is `true` and an enumeration
 * is `"CONFIRMED_DUPLICATE"` — three things a renderer guessing from the
 * runtime type would show as themselves. Guessing would also be unstable:
 * `"ACTIVE"` and `"Quezon"` are both strings, and only the field knows which
 * one has a vocabulary behind it.
 */
export type AuditFieldKind =
  /** Free text a person typed: a name, a street, a reason. */
  | { readonly kind: "TEXT" }
  /**
   * A number that means a quantity — an age threshold, a weight.
   *
   * It renders as its own digits, like `TEXT`, and is declared separately
   * because the map is also what a reader of this file learns the shape of a
   * field from. Nothing downstream distinguishes the two today.
   */
  | { readonly kind: "NUMBER" }
  /**
   * A code or a key rather than a sentence: a uuid, a PSGC code, a Clerk id.
   *
   * This one *does* survive into the rendered value, so a surface can set it
   * in a monospace face and not try to wrap it mid-token. It is rendered
   * verbatim and never resolved: `barangayId` is a uuid, and turning it into a
   * barangay's name would be a query per entry per page — the cost #103
   * refused for the actor, for the same reason. §56's staff table shows the
   * same kind of identifier and says so.
   */
  | { readonly kind: "IDENTIFIER" }
  /** A calendar day, stored as `YYYY-MM-DD` and read as a date (§39, #75). */
  | { readonly kind: "DATE" }
  /**
   * An *instant*, stored as a timestamp and printed in the municipality's own
   * zone — distinct from `DATE`, which truncates to the calendar day it is
   * given and would report a 01:00 Manila verification as the previous day
   * (#138).
   */
  | { readonly kind: "TIMESTAMP" }
  /**
   * A flag, with the words each side of it means. "true"/"false" is the
   * column's vocabulary; "On file"/"None on file" is the reader's.
   */
  | { readonly kind: "BOOLEAN"; readonly whenTrue: string; readonly whenFalse: string }
  /** A closed value set, with a word for each member. */
  | { readonly kind: "ENUM"; readonly values: Readonly<Record<string, string>> }
  /** An array, with an optional vocabulary for its members (§27's roles). */
  | { readonly kind: "LIST"; readonly values?: Readonly<Record<string, string>> }
  /**
   * A nested object with no fixed shape — a flag's parameters, a merge's
   * field-by-field choices — rendered as its own labelled entries.
   */
  | { readonly kind: "DETAILS"; readonly keys?: Readonly<Record<string, string>> }
  /**
   * A field whose name travels and whose value does not (§73).
   *
   * Phase 6 settled the convention this renders: the field name is not the
   * secret, the value is, so a contact number replaced by another is a
   * *genuine change to a named field* rather than a no-op to filter out — see
   * `CONTACT_VALUE_WITHHELD` in `@/modules/residents/auditable`, which writes
   * the marker on both sides precisely so the change is not lost.
   *
   * Unconditional, and stronger than reading that marker back: the renderer
   * discloses nothing for this field whatever the row holds. That matters
   * because one writer does store a real one — §53's merge records the
   * survivor's whole §39 record, mobile number included (#96) — and an audit
   * reader holding only `org:audit:read` is explicitly not entitled to it.
   * `null` still renders as "there was none", because *whether* a number is on
   * file is the derived fact §46 records on purpose.
   */
  | { readonly kind: "WITHHELD" };

export type AuditFieldPresentation = {
  /** What the field is called on screen. */
  readonly label: string;
  readonly kind: AuditFieldKind;
  /**
   * A grant the reader must hold for this field to be served to them at all
   * (§73, §21.3).
   *
   * Absent from almost every field, and that is the honest state of §21.3
   * rather than an omission. The three roles holding `org:audit:read` —
   * municipal administrator, municipal employee, barangay administrator — all
   * hold `org:resident:read`, so a resident's identity and address in the
   * trail are no more than each of them is served on the resident's own page;
   * and the one resident value that *is* restricted, the mobile number, is
   * withheld from everybody by `WITHHELD` above rather than shown to some,
   * because the row usually holds a marker rather than a number and printing
   * the marker to a privileged reader would tell them nothing.
   *
   * What remains is the invitee's email address, and it is a real case: the
   * only surface that puts one on the wire is `POST /api/users/invitations`,
   * which requires `org:user:invite` — a grant a municipal employee and a
   * barangay administrator do not hold. Serving it through the trail would
   * hand them a personal contact detail the application refuses them
   * everywhere else, which is the side door `@/modules/residents/auditable`
   * argues about the mobile number.
   *
   * The check is made where the entry is serialised (`renderAuditChanges`) and
   * nowhere else, so a component cannot be the thing that remembers to hide
   * it: the field is absent from the payload the reader is served.
   */
  readonly restrictedTo?: OrganizationPermission;
};

export type AuditEntityPresentation<K extends AuditEntityType = AuditEntityType> = {
  readonly entityType: K;
  /** What the entity is called on screen — "Resident", "Feature flag". */
  readonly label: string;
  /**
   * Every key this entity's writers can put in `changed_fields`.
   *
   * A record rather than a tuple, because the key set is the union of what
   * several writers record about one entity — a resident's registration, its
   * edit, its archival and §53's merge all file against `resident` — and no
   * single type in the codebase spans them.
   */
  readonly fields: Readonly<Record<string, AuditFieldPresentation>>;
};

export type AuditActionPresentation<A extends AuditAction = AuditAction> = {
  readonly action: A;
  /** The entity type this action is filed against — see `AUDIT_ACTIONS`. */
  readonly entityType: AuditEntityType;
  /** A column's worth: "Registered", "Archived". */
  readonly label: string;
  /** A line of the reader's own language, for the entry's own page. */
  readonly summary: string;
  /**
   * Whether the event brought the record into existence.
   *
   * The diff cannot answer this on its own. `buildAuditDiff(null, …)` records
   * `null` as the previous value of every key, so a creation and an edit that
   * cleared everything are the same three columns; the action is what tells
   * them apart. #104 asks a creation to render with *no before side*, and this
   * is what decides that (`RenderedAuditDiff.hasPrevious`).
   */
  readonly creation: boolean;
};

/* -------------------------------------------------------------------------
 * What a rendered diff is
 * ---------------------------------------------------------------------- */

/**
 * One side of one changed field, already in the reader's words.
 *
 * A closed union rather than a string, because three of the cases are not
 * text and must not be rendered as if they were: an absent value has to read
 * as *cleared* rather than as a blank cell, a withheld one has to say so
 * rather than print a marker, and a list or a nested object has its own
 * layout. A component that forgets a case is a compile error.
 */
/**
 * These tags are the *rendered* shapes and are deliberately fewer than
 * `AuditFieldKind`'s: a date, a boolean, an enumeration and a number all
 * arrive here as `TEXT`, already in the reader's words, because a surface has
 * nothing left to decide about them. The two unions share four spellings and
 * are not the same union — a component switches on this one.
 */
export type RenderedValue =
  /**
   * There is no value on this side.
   *
   * On the *after* side of an edit this is a clearing and must be given a
   * word — "Cleared", "None" — never an empty cell, which is what #104's
   * "renders as cleared, not as blank" asks for. On the *before* side it is
   * "there was none". A field that was not part of the change is not here at
   * all: it is absent from `fields`.
   */
  | { readonly kind: "NONE" }
  /** There is a value and this reader is not shown it (§73). */
  | { readonly kind: "WITHHELD" }
  | { readonly kind: "TEXT"; readonly text: string }
  /** A code, for a surface that sets one differently — see the field kind. */
  | { readonly kind: "IDENTIFIER"; readonly text: string }
  | { readonly kind: "LIST"; readonly items: readonly string[] }
  | {
      readonly kind: "DETAILS";
      readonly entries: readonly { readonly label: string; readonly text: string }[];
    };

export type RenderedAuditField = {
  /** The stored key, for a React key and for a test to assert on. */
  readonly field: string;
  /** What the reader is shown instead of the key. */
  readonly label: string;
  /** Null exactly when the diff's `hasPrevious` is false — a creation. */
  readonly previous: RenderedValue | null;
  readonly next: RenderedValue;
};

export type RenderedAuditDiff = {
  /**
   * Whether there is a before side to show at all. False for a creation, so a
   * table renders one column instead of two rather than a column of "None".
   */
  readonly hasPrevious: boolean;
  /**
   * The changed fields, in the order `changed_fields` states them, minus any
   * this reader may not see.
   *
   * Never an unchanged field: `buildAuditDiff` drops a key whose value did not
   * move before the row is written, and nothing here adds one back. Nothing
   * here drops one either — a field whose two sides *render* alike is still a
   * change, which is exactly the contact number replaced by another (§73).
   */
  readonly fields: readonly RenderedAuditField[];
};

/* -------------------------------------------------------------------------
 * Vocabularies shared by more than one entity
 * ---------------------------------------------------------------------- */

/**
 * §56's words for a role, and §56.2's for an account's state.
 *
 * Restated here rather than imported from `src/app/settings/users/labels.ts`:
 * a module may not import from the application layer, and the trail's
 * vocabulary is its own — it names what an entry *changed*, which is a
 * different sentence from the staff table's column heading even when the two
 * happen to agree today.
 *
 * Total over the closed role set, so a fifth role added to §21.2 is a compile
 * error here rather than a raw Clerk key in a history entry.
 */
const ROLE_VALUES: Readonly<Record<OrganizationRole, string>> = {
  "org:municipal_admin": "Municipal Admin",
  "org:municipal_employee": "Municipal Employee",
  "org:barangay_admin": "Barangay Admin",
  "org:barangay_employee": "Barangay Employee",
};

/** §56.2's and §55's two states, which `users` and `barangays` both spell. */
const ACTIVATION_VALUES = {
  ACTIVE: "Active",
  INACTIVE: "Inactive",
} as const satisfies Record<string, string>;

/** §47's lifecycle for a resident's record. */
const RESIDENT_STATUS_VALUES = {
  ACTIVE: "Active",
  ARCHIVED: "Archived",
  MERGED: "Merged",
} as const satisfies Record<string, string>;

/** ADR-0005's three tenant states. */
const MUNICIPALITY_STATUS_VALUES = {
  PROVISIONING: "Being provisioned",
  ACTIVE: "Active",
  ARCHIVED: "Archived",
} as const satisfies Record<string, string>;

/** §44's four verdicts on a pair. */
const DUPLICATE_CANDIDATE_STATUS_VALUES = {
  PENDING: "Pending review",
  CONFIRMED_DUPLICATE: "Confirmed duplicate",
  NOT_DUPLICATE: "Not a duplicate",
  MERGED: "Merged",
} as const satisfies Record<string, string>;

/** §18's two kinds of hostname. */
const DOMAIN_TYPE_VALUES = {
  PLATFORM_SUBDOMAIN: "Platform subdomain",
  CUSTOM_DOMAIN: "Custom domain",
} as const satisfies Record<string, string>;

/**
 * §87's onboarding lifecycle, as `municipality_domains.status` spells it
 * (#137), with #140's two give-up states.
 *
 * The give-up labels say who stopped rather than what is wrong, because that is
 * the fact the status carries that the reason column does not: the domain is
 * exactly as pending, or exactly as dark, as it was — what changed is that
 * nothing is going to check it again unless somebody asks.
 */
const DOMAIN_STATUS_VALUES = {
  PENDING_VERIFICATION: "Awaiting DNS verification",
  VERIFIED: "Verified, not yet serving",
  ACTIVE: "Serving",
  VERIFICATION_ABANDONED: "Verification given up on",
  ACTIVATION_ABANDONED: "Verified; activation given up on",
} as const satisfies Record<string, string>;

/**
 * Why a DNS check did not prove a domain (#138).
 *
 * Declared *here* and imported by the domains module, rather than restated on
 * both sides the way `DOMAIN_STATUS_VALUES` above restates the status enum.
 * The direction matters: this file is read by the browser and may not import
 * from a module that carries repositories (CODING_STANDARDS 6.6), but the
 * dependency the other way is already there — `verification.ts` imports
 * `writeAuditLog` from this module — so the vocabulary lives at the end every
 * side can reach.
 *
 * That is what makes drift impossible rather than merely tested for.
 * `VerificationFailureReason` is `keyof typeof` this object, so #140's fifth
 * reason does not typecheck until it has a label here — where the alternative
 * was a second list and a test that does not in fact watch it, since
 * `audit-presentation-coverage` scans for action constants and entity types
 * and never looks at a field's vocabulary (see the note on
 * `AUDIT_ENTITIES`). An unlabelled key is dropped from the rendered entry
 * silently, which is exactly the failure a type is better at catching.
 */
export const DOMAIN_VERIFICATION_FAILURE_VALUES = {
  NO_DNS_RECORD: "No record found at that name yet",
  NO_TXT_RECORD: "The name exists but publishes no TXT record",
  TOKEN_MISMATCH: "A TXT record is published, but not this domain's token",
  LOOKUP_FAILED: "The check could not be performed",
} as const satisfies Record<string, string>;

/**
 * Why an activation did not leave a domain serving (#139).
 *
 * Declared here for the reason `DOMAIN_VERIFICATION_FAILURE_VALUES` is, and
 * read the same way round: `ActivationFailureReason` in
 * `@/modules/domains/provider` is `keyof typeof` this object, so a fifth reason
 * does not typecheck until an auditor has a label for it.
 *
 * **Distinct from a verification failure, which is the point of the column.**
 * A verification failure is a statement about the `_vercel` TXT record — our
 * own proof that the zone is the municipality's. Every reason here is a
 * statement about the *host*: whether it could be reached at all, and if it
 * could, what it said about serving this hostname. A domain can carry one of
 * each, and they ask the administrator for different things.
 *
 * `PROVIDER_UNAVAILABLE` is the one that is not the provider's opinion — we
 * never got one — and is the only retryable member; the rest are the provider
 * having answered no. `PROVIDER_REJECTION_REASONS` is that partition, exported
 * beside the type rather than restated by each reader.
 */
export const DOMAIN_ACTIVATION_FAILURE_VALUES = {
  PROVIDER_UNAVAILABLE: "The hosting provider could not be reached",
  OWNED_ELSEWHERE: "Another account at the hosting provider holds this domain",
  MISCONFIGURED_DNS: "The hostname does not resolve to the hosting provider",
  PROVIDER_REFUSED: "The hosting provider refused this hostname",
} as const satisfies Record<string, string>;

/** Why an invitation's chosen barangay was not applied on acceptance (§56.1). */
const SCOPE_DROP_REASON_VALUES = {
  BARANGAY_INACTIVE: "The chosen barangay was no longer active",
} as const satisfies Record<string, string>;

/**
 * §39's fields as a person reads them.
 *
 * Total over the contract's own field list, so a field added to §39 is a
 * compile error here rather than an unlabelled row in somebody's history. A
 * type-only import, so this file stays free of zod and of the residents
 * module's dependencies.
 *
 * Used three times over: as the resident entity's own field labels, as the
 * vocabulary of §53's `agreedFields` list, and as the keys of its `chosenFrom`
 * object — so "Purok / Sitio" cannot be spelled one way where it changed and
 * another way where a merge chose between two of them.
 */
const RESIDENT_FIELD_VALUES: Readonly<Record<ResidentField, string>> = {
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Last name",
  suffix: "Suffix",
  dateOfBirth: "Date of birth",
  sex: "Sex",
  civilStatus: "Civil status",
  citizenship: "Citizenship",
  purokSitio: "Purok / Sitio",
  houseNumber: "House number",
  street: "Street",
  additionalAddress: "Additional address information",
  mobileNumber: "Mobile number",
  email: "Email",
};

/** §39's two value sets, in the words the registration form offers them in. */
const SEX_VALUES = {
  MALE: "Male",
  FEMALE: "Female",
} as const satisfies Record<string, string>;

const CIVIL_STATUS_VALUES = {
  SINGLE: "Single",
  MARRIED: "Married",
  WIDOWED: "Widowed",
  SEPARATED: "Separated",
  ANNULLED: "Annulled",
  DIVORCED: "Divorced",
} as const satisfies Record<string, string>;

/** §40's three classifications, as §52's filter names them (#75). */
const AGE_GROUP_VALUES = {
  MINOR: "Minor",
  ADULT: "Adult",
  SENIOR: "Senior citizen",
} as const satisfies Record<string, string>;

/**
 * What bounded an export's rows — the actor's own resolved scope (§22.1, §61).
 *
 * The *scope*, never the `barangayId` filter beside it: a barangay-scoped
 * actor's file is their own barangay whatever they filtered by, because the
 * repository applies the scope first and drops that filter entirely.
 */
const EXPORT_SCOPE_VALUES = {
  MUNICIPALITY: "Every barangay in the municipality",
  BARANGAY: "The exporter's own barangay",
} as const satisfies Record<string, string>;

/** §42's signals, for the weight each one carries (§42's tuning, #98). */
const DUPLICATE_SIGNAL_VALUES = {
  NAME_EXACT: "identical names",
  NAME_SIMILAR: "very similar names",
  DATE_OF_BIRTH_EXACT: "same date of birth",
  DATE_OF_BIRTH_TRANSPOSED: "date of birth with two digits swapped",
  BARANGAY: "same barangay",
  SEX: "same sex",
  ADDRESS: "same address",
  HOUSE_NUMBER: "same house number",
  PUROK_SITIO: "same purok or sitio",
  MOBILE_NUMBER: "same mobile number",
  MIDDLE_NAME: "same middle name",
} as const satisfies Record<(typeof DUPLICATE_SIGNALS)[number], string>;

/* -------------------------------------------------------------------------
 * Field kinds, as short constructors so the maps below stay readable
 * ---------------------------------------------------------------------- */

const TEXT = { kind: "TEXT" } as const satisfies AuditFieldKind;
const NUMBER = { kind: "NUMBER" } as const satisfies AuditFieldKind;
const IDENTIFIER = { kind: "IDENTIFIER" } as const satisfies AuditFieldKind;
const DATE = { kind: "DATE" } as const satisfies AuditFieldKind;
const TIMESTAMP = { kind: "TIMESTAMP" } as const satisfies AuditFieldKind;
const WITHHELD = { kind: "WITHHELD" } as const satisfies AuditFieldKind;

const booleanField = (whenTrue: string, whenFalse: string): AuditFieldKind => ({
  kind: "BOOLEAN",
  whenTrue,
  whenFalse,
});

const enumField = (values: Readonly<Record<string, string>>): AuditFieldKind => ({
  kind: "ENUM",
  values,
});

const listField = (values?: Readonly<Record<string, string>>): AuditFieldKind => ({
  kind: "LIST",
  values,
});

const detailsField = (keys?: Readonly<Record<string, string>>): AuditFieldKind => ({
  kind: "DETAILS",
  keys,
});

/**
 * This file's own two vocabularies, read **at render time** rather than built
 * at module evaluation (#133).
 *
 * §46's export records which action and which entity type the reader narrowed
 * the trail to (`filter.action`, `filter.entityType` below), and the words for
 * those are `AUDIT_ACTION_PRESENTATIONS` and `AUDIT_ENTITIES` — the very maps
 * the field is declared inside. A copy of twenty-eight action labels written
 * out here would be the second spelling that rots the day somebody renames
 * one, and `enumField(…)` called where the field is declared would read a
 * `const` that is still in its temporal dead zone.
 *
 * So the kind is a getter over a memoized lookup: nothing is read until an
 * entry is rendered, by which time both maps exist, and the record is built
 * once per process rather than once per field of every row. `renderValue`
 * falls back to the stored key for a value the record does not name, so the
 * degradation if either map ever loses a member is the raw key rather than a
 * throw.
 */
let actionVocabulary: Readonly<Record<string, string>> | null = null;

function auditActionVocabulary(): Readonly<Record<string, string>> {
  actionVocabulary ??= Object.fromEntries(
    AUDIT_ACTIONS.map((action) => [action, AUDIT_ACTION_PRESENTATIONS[action].label]),
  );

  return actionVocabulary;
}

let entityTypeVocabulary: Readonly<Record<string, string>> | null = null;

function auditEntityTypeVocabulary(): Readonly<Record<string, string>> {
  entityTypeVocabulary ??= Object.fromEntries(
    AUDIT_ENTITY_TYPES.map((entityType) => [entityType, AUDIT_ENTITIES[entityType].label]),
  );

  return entityTypeVocabulary;
}

/**
 * §42's weights, which are the one field set built rather than written: the
 * key is `weight.<signal>` (see `auditableScoring` in
 * `@/modules/duplicates/scoring-administration`), so a twelfth signal would
 * otherwise arrive as an unlabelled key naming itself.
 */
const DUPLICATE_WEIGHT_FIELDS: Readonly<Record<string, AuditFieldPresentation>> =
  Object.fromEntries(
    DUPLICATE_SIGNALS.map((signal) => [
      `weight.${signal}`,
      { label: `Weight for ${DUPLICATE_SIGNAL_VALUES[signal]}`, kind: NUMBER },
    ]),
  );

/* -------------------------------------------------------------------------
 * The presentation maps
 * ---------------------------------------------------------------------- */

/**
 * Every audited entity type, its name and its fields.
 *
 * Indexed by `AuditEntityType`, so a member of the tuple with no entry here —
 * or an entry here for something not in the tuple — fails to compile.
 */
export const AUDIT_ENTITIES: {
  readonly [K in AuditEntityType]: AuditEntityPresentation<K>;
} = {
  /**
   * Four writers file against `resident`: the registration (§45), the edit
   * (§49), the archival and restoration (§47) and §53's merge. The field set
   * is their union, which is why it is wider than §39.
   */
  resident: {
    entityType: "resident",
    label: "Resident",
    fields: {
      ...Object.fromEntries(
        Object.entries(RESIDENT_FIELD_VALUES).map(([field, label]) => [
          field,
          { label, kind: TEXT },
        ]),
      ),
      dateOfBirth: { label: RESIDENT_FIELD_VALUES.dateOfBirth, kind: DATE },
      sex: { label: RESIDENT_FIELD_VALUES.sex, kind: enumField(SEX_VALUES) },
      civilStatus: {
        label: RESIDENT_FIELD_VALUES.civilStatus,
        kind: enumField(CIVIL_STATUS_VALUES),
      },
      // Never disclosed, whatever the row holds — see `WITHHELD`'s own note.
      mobileNumber: { label: RESIDENT_FIELD_VALUES.mobileNumber, kind: WITHHELD },
      /**
       * The derived fact the registration records in the number's place: that
       * there is one, and not which. `auditableResident` explains why it is a
       * projection rather than the column.
       */
      mobileNumberRecorded: {
        label: "Mobile number on file",
        kind: booleanField("On file", "None on file"),
      },
      residentCode: { label: "Resident code", kind: IDENTIFIER },
      status: { label: "Record status", kind: enumField(RESIDENT_STATUS_VALUES) },
      deletionReason: { label: "Reason for archiving", kind: TEXT },
      // §53's merge, which files against the survivor and names the other
      // record in the diff rather than writing a second entry (#96).
      mergedResidentId: { label: "Absorbed record", kind: IDENTIFIER },
      mergedResidentCode: { label: "Absorbed resident code", kind: IDENTIFIER },
      duplicateCandidateId: { label: "Duplicate pair", kind: IDENTIFIER },
      chosenFrom: {
        label: "Values taken from",
        kind: detailsField(RESIDENT_FIELD_VALUES),
      },
      agreedFields: {
        label: "Fields both records already agreed on",
        kind: listField(RESIDENT_FIELD_VALUES),
      },
      resolvedCandidateIds: {
        label: "Other duplicate pairs this closed",
        kind: listField(),
      },
    },
  },
  barangay: {
    entityType: "barangay",
    label: "Barangay",
    fields: {
      name: { label: "Name", kind: TEXT },
      psgcCode: { label: "PSGC code", kind: IDENTIFIER },
      status: { label: "Status", kind: enumField(ACTIVATION_VALUES) },
      address: { label: "Address", kind: TEXT },
      contactInformation: { label: "Contact information", kind: TEXT },
    },
  },
  user: {
    entityType: "user",
    label: "Staff account",
    fields: {
      role: { label: "Role", kind: enumField(ROLE_VALUES) },
      barangayId: { label: "Barangay", kind: IDENTIFIER },
      status: { label: "Account status", kind: enumField(ACTIVATION_VALUES) },
    },
  },
  user_invitation: {
    entityType: "user_invitation",
    label: "Invitation",
    fields: {
      // The one restricted field in the map — see `restrictedTo`'s note.
      emailAddress: {
        label: "Email address",
        kind: TEXT,
        restrictedTo: "org:user:invite",
      },
      role: { label: "Role", kind: enumField(ROLE_VALUES) },
      barangayId: { label: "Barangay", kind: IDENTIFIER },
      clerkInvitationId: { label: "Invitation", kind: IDENTIFIER },
      invitedByPlatformActor: {
        label: "Invited by platform administrator",
        kind: IDENTIFIER,
      },
      droppedReason: {
        label: "Why the barangay was not applied",
        kind: enumField(SCOPE_DROP_REASON_VALUES),
      },
    },
  },
  branding: {
    entityType: "branding",
    label: "Branding",
    fields: {
      appName: { label: "Application name", kind: TEXT },
      headerText: { label: "Header text", kind: TEXT },
      footerText: { label: "Footer text", kind: TEXT },
      primaryColor: { label: "Primary colour", kind: TEXT },
      secondaryColor: { label: "Secondary colour", kind: TEXT },
      accentColor: { label: "Accent colour", kind: TEXT },
      logoUrl: { label: "Logo", kind: TEXT },
      faviconUrl: { label: "Favicon", kind: TEXT },
    },
  },
  municipality_domain: {
    entityType: "municipality_domain",
    label: "Domain",
    fields: {
      municipalityId: { label: "Municipality", kind: IDENTIFIER },
      hostname: { label: "Hostname", kind: TEXT },
      domainType: { label: "Kind", kind: enumField(DOMAIN_TYPE_VALUES) },
      isPrimary: {
        label: "Primary hostname",
        kind: booleanField("Primary", "Not the primary"),
      },
      isVerified: { label: "Verified", kind: booleanField("Verified", "Not verified") },
      isActive: { label: "Serving", kind: booleanField("Serving", "Not serving") },
      status: { label: "Onboarding status", kind: enumField(DOMAIN_STATUS_VALUES) },
      /** When DNS proved the zone was the municipality's (#138). */
      verifiedAt: { label: "Verified on", kind: TIMESTAMP },
      /**
       * Why the last check did not prove it — the one refusal reason in this
       * phase that *is* the reader's to see, because it is a fact about their
       * own zone rather than a rule of ours (see `VerificationFailureReason`).
       */
      verificationFailureReason: {
        label: "Reason",
        kind: enumField(DOMAIN_VERIFICATION_FAILURE_VALUES),
      },
      /**
       * How many checks have run. On the trail because it is what makes two
       * identical failures two legible entries rather than one repeated with
       * an empty diff, and because it is the count #140's give-up is bounded
       * by.
       */
      verificationAttempts: { label: "Checks run", kind: NUMBER },
      /**
       * When the scheduled re-check stopped trying (#140, criterion 6). On the
       * trail because it is the one transition in this phase that nobody asked
       * for: an administrator reading their history has to be able to see that
       * the platform stopped on its own, and when, or the domain simply appears
       * to have gone quiet.
       */
      verificationGivenUpAt: { label: "Given up on", kind: TIMESTAMP },
      /**
       * How many provider registrations have been attempted (#140) — the
       * activation half of `verificationAttempts`, and the count the activation
       * give-up is bounded by.
       */
      activationAttempts: { label: "Registrations attempted", kind: NUMBER },
      /**
       * Why the host is not serving the domain yet (#139) — the other half of
       * the story `verificationFailureReason` tells, and never the same fact.
       * On the trail because "the DNS was proved and the domain still went
       * dark" is exactly the sequence an auditor and an operator need to be
       * able to read off one entry.
       */
      activationFailureReason: {
        label: "Host's answer",
        kind: enumField(DOMAIN_ACTIVATION_FAILURE_VALUES),
      },
      /**
       * When the municipality retired the address (#141).
       *
       * On the trail because it is the column that distinguishes a removal from
       * every other way a domain stops serving: `isActive` going false is what
       * an activation failure does too, and an auditor reading "not serving"
       * needs to know whether somebody decided that or a third party did.
       */
      removedAt: { label: "Removed on", kind: TIMESTAMP },
    },
  },
  feature_flag: {
    entityType: "feature_flag",
    label: "Feature flag",
    fields: {
      enabled: { label: "State", kind: booleanField("Enabled", "Disabled") },
      /**
       * The flag's own parameters, with §27's targeting deliberately taken out
       * of them (ADR-0009) — `roles` below is the other half.
       */
      config: { label: "Parameters", kind: detailsField() },
      /**
       * #104's "a changed field naming a dimension rather than a column".
       * `config` and `roles` share one jsonb column, and
       * `@/modules/feature-flags/administration` diffs over the three
       * dimensions a super administrator writes rather than over §28's two
       * columns (ADR-0011) — so `changed_fields` says `roles`, and this is
       * what the administrator changed rather than what the database stored.
       */
      roles: { label: "Role targeting", kind: listField(ROLE_VALUES) },
    },
  },
  municipality: {
    entityType: "municipality",
    label: "Municipality",
    fields: {
      name: { label: "Name", kind: TEXT },
      province: { label: "Province", kind: TEXT },
      region: { label: "Region", kind: TEXT },
      psgcCode: { label: "PSGC code", kind: IDENTIFIER },
      status: { label: "Status", kind: enumField(MUNICIPALITY_STATUS_VALUES) },
      clerkOrgId: { label: "Clerk organization", kind: IDENTIFIER },
    },
  },
  duplicate_candidate: {
    entityType: "duplicate_candidate",
    label: "Possible duplicate",
    fields: {
      status: {
        label: "Decision",
        kind: enumField(DUPLICATE_CANDIDATE_STATUS_VALUES),
      },
    },
  },
  duplicate_scoring: {
    entityType: "duplicate_scoring",
    label: "Duplicate detection settings",
    fields: {
      threshold: { label: "Score at which a pair is raised", kind: NUMBER },
      nameSimilarityFloor: { label: "Name similarity floor", kind: NUMBER },
      ...DUPLICATE_WEIGHT_FIELDS,
    },
  },
  /**
   * §40's thresholds: a municipality-wide settings change with no resident
   * behind it, and the entry that answers "why did this resident become a
   * senior citizen with nobody editing them" (ADR-0020, ADR-0021). Nothing
   * about a classification is stored, so this row is the only record that the
   * definition moved.
   */
  classification_thresholds: {
    entityType: "classification_thresholds",
    label: "Resident classification thresholds",
    fields: {
      minorMaxAge: { label: "Oldest age still a minor", kind: NUMBER },
      seniorMinAge: { label: "Youngest age classified a senior citizen", kind: NUMBER },
    },
  },
  /**
   * §54's export, as the entry that accounts for it afterwards (§64, §46;
   * #132).
   *
   * Three things and no record: **what bounded it** (`scope`), **how it was
   * narrowed** (the `filter.` keys) and **how much left** (the count). There
   * is deliberately no resident here — the entry accounts for a release, and a
   * copy of the rows released would be the register a second time, in the one
   * table that may never be edited.
   *
   * **Who** is not in this map because it is not a field: `actor_id` and
   * `actor_role` are the row's own columns. **Where** likewise — the resolved
   * barangay is `audit_logs.barangay_id`, which is §46's scope column and what
   * the viewer's barangay filter reads, so `scope` below names the *mode* and
   * does not restate the id beside it.
   *
   * The `filter.` prefix is `duplicate_scoring`'s `weight.` shape, and it earns
   * its place here: it keeps §52's nine filters and §51's term visibly apart
   * from the two facts that are not filters at all, in a `changed_fields` list
   * a reader scans.
   *
   * These keys are recorded **as the caller's query was parsed**, which is why
   * `filter.barangayId` can name a barangay the file is not of: a
   * barangay-scoped actor's file is their own barangay whatever they asked
   * for, because the repository applies the scope first and drops that filter.
   * Recorded anyway rather than quietly dropped, because what an actor *asked
   * for* is the fact an auditor is most likely to want and the one nothing
   * else records; `scope` beside it is what the file was actually bounded by.
   *
   * The window is absent on purpose. §54's file is the whole filtered set and
   * `streamResidentExport` reads neither `limit` nor `offset`, so recording
   * them would claim a bound that did not apply.
   */
  report_export: {
    entityType: "report_export",
    label: "Report export",
    fields: {
      scope: { label: "Rows bounded to", kind: enumField(EXPORT_SCOPE_VALUES) },
      /**
       * **The size of the filtered set at the moment the export opened**, not
       * a tally of rows the reader received — which no server ever observes.
       *
       * §46 wants the entry written before the first byte, because an export
       * that fell over halfway is still a release of everything already sent.
       * A streamed export does not know its length until it has finished, so
       * the figure is counted first, over the identical predicate the file is
       * walked with (`countResidentExport`). For an export that completes it
       * equals the data rows in the file exactly; for a cancelled download it
       * over-reports, which is the safe direction for a release trail. That
       * function's own note is where the trade-off is argued.
       */
      residentCount: { label: "Residents in this export", kind: NUMBER },
      /**
       * The same fact for #133's export of the trail, under a different word
       * because it counts a different thing: an entry of §46's trail, not a
       * person on the register. `ReportExportEvent.count` names the field for
       * exactly this reason, and this map is the union of what every writer
       * against `report_export` records.
       *
       * Counted before the file opens, over the identical predicate the file
       * is walked with (`countAuditTrail`), so it is exact for an export that
       * completes and over-reports for a cancelled download — the same
       * trade-off, argued in full beside `residentCount` above.
       */
      auditEntryCount: { label: "Audit entries in this export", kind: NUMBER },
      /**
       * The barangay filter, shared by both exports because it is the same
       * filter: §46's trail and §50's registry each narrow by a unit of this
       * municipality, and a second key would be two spellings of one fact.
       */
      "filter.barangayId": { label: "Filtered to barangay", kind: IDENTIFIER },
      "filter.ageGroup": {
        label: "Filtered to classification",
        kind: enumField(AGE_GROUP_VALUES),
      },
      "filter.sex": { label: "Filtered to sex", kind: enumField(SEX_VALUES) },
      "filter.civilStatus": {
        label: "Filtered to civil status",
        kind: enumField(CIVIL_STATUS_VALUES),
      },
      "filter.status": {
        label: "Filtered to record status",
        kind: enumField(RESIDENT_STATUS_VALUES),
      },
      "filter.registeredFrom": { label: "Registered on or after", kind: DATE },
      "filter.registeredTo": { label: "Registered on or before", kind: DATE },
      "filter.updatedFrom": { label: "Updated on or after", kind: DATE },
      "filter.updatedTo": { label: "Updated on or before", kind: DATE },
      /**
       * §51's term, as typed — and **restricted**, which is the one field here
       * that needs to be.
       *
       * A term is usually a name, and a name would be no more than every
       * holder of `org:audit:read` is served on the resident's own page. But
       * §51's search also matches `normalized_phone`, so a term can *be* a
       * mobile number — and `RESIDENT_CONTACT_PERMISSION` says in as many
       * words that **seeing a number and confirming one by search are one
       * disclosure**. Recorded unrestricted, this field would undo that: a
       * municipal administrator holds the contact grant and may search by
       * number, a municipal employee holds `org:audit:read` and does *not*
       * hold the contact grant, and the trail would hand the second the number
       * the first typed — the side door §73 closes on the resident's page, on
       * §51's results and, through `WITHHELD`, on every other entry here.
       *
       * The grant is the contact one rather than a term-shaped guess, because
       * nothing at serialisation can tell a name from a number reliably and a
       * rule that tried would be wrong in the direction that discloses. A
       * reader without it is not shown that a term was used at all, which is
       * `renderAuditChanges`'s treatment of every restricted field and the
       * reason it drops them rather than blanking them.
       */
      "filter.q": {
        label: "Search term",
        kind: TEXT,
        restrictedTo: RESIDENT_CONTACT_PERMISSION,
      },
      /**
       * §46's filters, as #133's export of the trail recorded them.
       *
       * **None of them is restricted, and that is a decision rather than an
       * omission** — the hazard `filter.q` above is the answer to was checked
       * against each of these and none of them carries it. §46's trail offers
       * no free-text search: every filter is a closed tuple (`action`,
       * `entityType`), an identifier of a row this reader may already name
       * (`actor`, `barangayId`), or a calendar day (`recordedFrom`,
       * `recordedTo`). There is no field a reader could type a mobile number
       * into, so there is nothing here that could carry one into the trail
       * the way §51's term could.
       *
       * The actor is the *filter's own value* — `user:<clerk id>` or
       * `role:<role key>` — and is recorded as the contract parsed it rather
       * than resolved to a person. `IDENTIFIER` because that is what it is:
       * the mirror holds a Clerk id and never a name or an address (#103), and
       * every reader of this trail is already shown that same id on every
       * entry an identified actor wrote.
       */
      "filter.actor": { label: "Filtered to actor", kind: IDENTIFIER },
      "filter.action": {
        label: "Filtered to action",
        // A getter for the reason `auditActionVocabulary` gives: the words are
        // this file's own action map, which is declared below this one.
        get kind() {
          return enumField(auditActionVocabulary());
        },
      },
      "filter.entityType": {
        label: "Filtered to record type",
        get kind() {
          return enumField(auditEntityTypeVocabulary());
        },
      },
      "filter.recordedFrom": { label: "Recorded on or after", kind: DATE },
      "filter.recordedTo": { label: "Recorded on or before", kind: DATE },
    },
  },
};

/**
 * Every audited action, its words and whether it created the record.
 *
 * Indexed by `AuditAction` for the same reason `AUDIT_ENTITIES` is indexed by
 * `AuditEntityType`: the tuple and the map cannot drift.
 */
export const AUDIT_ACTION_PRESENTATIONS: {
  readonly [A in AuditAction]: AuditActionPresentation<A>;
} = {
  "resident.created": {
    action: "resident.created",
    entityType: "resident",
    label: "Registered",
    summary: "A resident was registered.",
    creation: true,
  },
  "resident.updated": {
    action: "resident.updated",
    entityType: "resident",
    label: "Details corrected",
    summary: "A resident's details were corrected.",
    creation: false,
  },
  "resident.archived": {
    action: "resident.archived",
    entityType: "resident",
    label: "Archived",
    summary: "A resident's record was archived, with a reason.",
    creation: false,
  },
  "resident.restored": {
    action: "resident.restored",
    entityType: "resident",
    label: "Restored",
    summary: "An archived resident's record was brought back.",
    creation: false,
  },
  "resident.merged": {
    action: "resident.merged",
    entityType: "resident",
    label: "Merged",
    summary: "Two records of the same resident were consolidated into this one.",
    creation: false,
  },
  "barangay.created": {
    action: "barangay.created",
    entityType: "barangay",
    label: "Added",
    summary: "A barangay was added to the municipality.",
    creation: true,
  },
  "barangay.updated": {
    action: "barangay.updated",
    entityType: "barangay",
    label: "Details corrected",
    summary: "A barangay's details were corrected.",
    creation: false,
  },
  "barangay.deactivated": {
    action: "barangay.deactivated",
    entityType: "barangay",
    label: "Deactivated",
    summary: "A barangay stopped accepting new records.",
    creation: false,
  },
  "barangay.reactivated": {
    action: "barangay.reactivated",
    entityType: "barangay",
    label: "Reactivated",
    summary: "A barangay was brought back into use.",
    creation: false,
  },
  "user.assigned": {
    action: "user.assigned",
    entityType: "user",
    label: "Role or barangay changed",
    summary: "A staff account's role or barangay was changed.",
    creation: false,
  },
  "user.deactivated": {
    action: "user.deactivated",
    entityType: "user",
    label: "Deactivated",
    summary: "A staff account was closed and may no longer act.",
    creation: false,
  },
  "user.reactivated": {
    action: "user.reactivated",
    entityType: "user",
    label: "Reactivated",
    summary: "A closed staff account was allowed to act again.",
    creation: false,
  },
  /**
   * Filed against `user_invitation` rather than `user`, which is why the two
   * tuples are separate: at this moment the invitation exists and the user
   * does not.
   */
  "user.invited": {
    action: "user.invited",
    entityType: "user_invitation",
    label: "Invited",
    summary: "Somebody was invited to join the municipality's staff.",
    creation: true,
  },
  "user_invitation.scope_dropped": {
    action: "user_invitation.scope_dropped",
    entityType: "user_invitation",
    label: "Chosen barangay not applied",
    summary:
      "An invitation was accepted and the barangay chosen for it could not be applied, so the account arrived with no access.",
    creation: false,
  },
  "branding.updated": {
    action: "branding.updated",
    entityType: "branding",
    label: "Changed",
    summary: "The municipality's branding was changed.",
    creation: false,
  },
  "municipality_domain.assigned": {
    action: "municipality_domain.assigned",
    entityType: "municipality_domain",
    label: "Assigned",
    summary: "A hostname was assigned to the municipality.",
    creation: true,
  },
  /**
   * The same table, written by the municipality itself rather than by the
   * platform (#137, story 15).
   *
   * A second action rather than a reuse of `assigned`, because a reader of the
   * trail is asking who decided: "assigned" is a super administrator giving a
   * tenant an address (§21.4), and "registered" is the tenant claiming one. The
   * row's `actor_role` distinguishes them too, but a label that says "Assigned"
   * over a municipal administrator's own act would be the trail telling them
   * something happened *to* them.
   */
  "municipality_domain.registered": {
    action: "municipality_domain.registered",
    entityType: "municipality_domain",
    label: "Registered",
    summary: "The municipality registered a hostname.",
    creation: true,
  },
  /**
   * The DNS proof landing (#138, story 15).
   *
   * `creation: false`: the row existed — the registration created it — and what
   * this entry records is a column moving. #104 renders a creation with no
   * before side, and a verification whose before side was hidden would not say
   * the thing an auditor is reading it for, which is that the domain was
   * *previously* unproven.
   */
  "municipality_domain.verified": {
    action: "municipality_domain.verified",
    entityType: "municipality_domain",
    label: "Verified",
    summary: "A DNS check proved the municipality controls this domain.",
    creation: false,
  },
  /**
   * And not landing, which is its own event rather than the same one with a
   * different diff: an operator and an auditor both ask "how many times has
   * this failed, and why", and §46's action filter is what answers it.
   */
  "municipality_domain.verification_failed": {
    action: "municipality_domain.verification_failed",
    entityType: "municipality_domain",
    label: "Verification failed",
    summary: "A DNS check did not prove this domain, and it stays unverified.",
    creation: false,
  },
  /**
   * The hostname starting to serve (#139, criterion 8).
   *
   * The entry #12's central rule is proven by: before it the hostname 404s,
   * after it the hostname *is* the tenant. `creation: false` for the reason
   * `verified` is — the row existed, and what this records is `is_active`
   * moving, which is half of what tenant resolution reads.
   */
  "municipality_domain.activated": {
    action: "municipality_domain.activated",
    entityType: "municipality_domain",
    label: "Activated",
    summary: "The domain was registered with the host and now serves the municipality.",
    creation: false,
  },
  /**
   * And not starting, which is its own event for the reason
   * `verification_failed` is: an operator asks how many times the host has
   * refused and why, and §46's action filter is what answers it.
   *
   * Deliberately not folded into `verification_failed`. A domain here is
   * *proven* — its DNS is right and our check passed — and telling an
   * administrator their verification failed when it did not is how they spend a
   * day re-reading a TXT record that was never the problem.
   */
  "municipality_domain.activation_failed": {
    action: "municipality_domain.activation_failed",
    entityType: "municipality_domain",
    label: "Activation failed",
    summary: "The domain is verified, but the host is not serving it yet.",
    creation: false,
  },
  /**
   * A municipality naming its canonical address (#141, criterion 12).
   *
   * `creation: false`: the row existed, and what this records is `is_primary`
   * moving. One entry for the whole decision rather than a pair — a promotion
   * demotes an incumbent in the same transaction, and a reader asking "which
   * address is theirs, and since when" should not have to reconstruct it from
   * two rows. §46's timeline already puts the previous primary's own entry
   * before this one.
   */
  "municipality_domain.made_primary": {
    action: "municipality_domain.made_primary",
    entityType: "municipality_domain",
    label: "Made primary",
    summary: "This hostname became the municipality's primary address.",
    creation: false,
  },
  /**
   * An address retired (#141, criteria 10 and 12).
   *
   * **The entry an auditor reads a change of address from**, which is why
   * removal deactivates rather than deletes: the row survives, so this entry
   * and every earlier one about the same hostname can still be resolved to a
   * name by `subjects.ts` instead of rendering as a bare uuid.
   *
   * `creation: false`, and deliberately not paired with a "restored" action.
   * Nothing in this phase brings a removed domain back — the lifecycle writes
   * carry `removed_at IS NULL` in their predicates — so an action for it would
   * be a label for a state no writer can produce.
   */
  "municipality_domain.removed": {
    action: "municipality_domain.removed",
    entityType: "municipality_domain",
    label: "Removed",
    summary: "The municipality retired this hostname, and it no longer resolves.",
    creation: false,
  },
  /**
   * The schedule stopping (#140, criterion 10).
   *
   * Its own action rather than a last `verification_failed`, because it answers
   * a different question. Every `verification_failed` entry says the record was
   * not there *this time*; this one says nobody will look again — which is the
   * entry an administrator wondering why their onboarding went silent is
   * reading the trail for, and the one an operator diagnosing a dead
   * onboarding filters §46 for.
   *
   * Written with a null actor and the recorded role `scheduled_job` (§46): no
   * session decided it, and the trail says so rather than attributing the
   * platform's own timeout to whoever happened to press the button last.
   */
  "municipality_domain.verification_abandoned": {
    action: "municipality_domain.verification_abandoned",
    entityType: "municipality_domain",
    label: "Verification given up on",
    summary:
      "The scheduled re-check stopped trying to prove this domain, and nothing will check it again until somebody asks.",
    creation: false,
  },
  /**
   * The same, for the half the host owns.
   *
   * Two actions rather than one carrying which half it was, for the reason
   * `activation_failed` is not `verification_failed`: a domain here is
   * *proven*, and an entry telling its administrator their verification was
   * given up on would send them back to a TXT record that was never the
   * problem.
   */
  "municipality_domain.activation_abandoned": {
    action: "municipality_domain.activation_abandoned",
    entityType: "municipality_domain",
    label: "Activation given up on",
    summary:
      "The scheduled re-check stopped asking the host to serve this verified domain, and nothing will ask again until somebody does.",
    creation: false,
  },
  "feature_flag.created": {
    action: "feature_flag.created",
    entityType: "feature_flag",
    label: "First set",
    summary: "A feature flag was given a value for the first time.",
    creation: true,
  },
  "feature_flag.updated": {
    action: "feature_flag.updated",
    entityType: "feature_flag",
    label: "Changed",
    summary: "A feature flag's configuration or targeting was changed.",
    creation: false,
  },
  "feature_flag.enabled": {
    action: "feature_flag.enabled",
    entityType: "feature_flag",
    label: "Enabled",
    summary: "A feature was turned on.",
    creation: false,
  },
  "feature_flag.disabled": {
    action: "feature_flag.disabled",
    entityType: "feature_flag",
    label: "Disabled",
    summary: "A feature was turned off.",
    creation: false,
  },
  "municipality.created": {
    action: "municipality.created",
    entityType: "municipality",
    label: "Created",
    summary: "The municipality was created and began provisioning.",
    creation: true,
  },
  "municipality.activated": {
    action: "municipality.activated",
    entityType: "municipality",
    label: "Activated",
    summary: "The municipality finished provisioning and went live.",
    creation: false,
  },
  "municipality.updated": {
    action: "municipality.updated",
    entityType: "municipality",
    label: "Details corrected",
    summary: "The municipality's own details were corrected.",
    creation: false,
  },
  "municipality.archived": {
    action: "municipality.archived",
    entityType: "municipality",
    label: "Archived",
    summary: "The municipality was archived.",
    creation: false,
  },
  "duplicate_candidate.reviewed": {
    action: "duplicate_candidate.reviewed",
    entityType: "duplicate_candidate",
    label: "Decided",
    summary: "A possible duplicate pair was decided.",
    creation: false,
  },
  /**
   * §54's release of the register (§64, §46; #132).
   *
   * `creation: true`, and it is the right answer for the reason the flag
   * exists rather than by analogy: an export has **no before**. Nothing
   * changed, so a two-column diff would print "None" against every filter and
   * invite a reader to look for a previous state that never existed. With it
   * false the entry renders as one column of facts about the release, which is
   * what it is (`RenderedAuditDiff.hasPrevious`).
   */
  "resident.exported": {
    action: "resident.exported",
    entityType: "report_export",
    label: "Exported",
    summary:
      "A file of the register was exported, and these are the filters it was taken under and the number of residents it held.",
    creation: true,
  },
  "audit_trail.exported": {
    action: "audit_trail.exported",
    entityType: "report_export",
    /**
     * Named for its subject, unlike `resident.exported` beside it, because on
     * this screen the two would otherwise be one word.
     *
     * The action is the headline of an entry and the entity type is "Report
     * export" for both releases, so labelling this one "Exported" as well
     * would leave a reader scanning the trail unable to tell a file of the
     * register from a file of the trail without opening each entry. The other
     * label is #132's and is deliberately left alone — renaming it is a change
     * to what an existing entry reads as, and this asymmetry is the smaller
     * cost.
     */
    label: "Audit trail exported",
    summary:
      "A file of this municipality's audit trail was exported, and these are the filters it was taken under and the number of entries it held.",
    creation: true,
  },
  "duplicate_scoring.updated": {
    action: "duplicate_scoring.updated",
    entityType: "duplicate_scoring",
    label: "Tuning changed",
    summary:
      "The municipality's duplicate detection was retuned, so every warning raised afterwards was decided by different numbers.",
    creation: false,
  },
  "classification_thresholds.updated": {
    action: "classification_thresholds.updated",
    entityType: "classification_thresholds",
    label: "Thresholds changed",
    summary:
      "The ages at which a resident counts as a minor or a senior citizen were changed, so residents' classifications moved without anybody editing their records.",
    creation: false,
  },
};

/* -------------------------------------------------------------------------
 * Lookups, with the fallback a text column needs
 * ---------------------------------------------------------------------- */

/**
 * `entity_type` and `action` are `text` columns, not enumerations, so a row
 * written by a newer deployment can name something this build has never heard
 * of. That is not corruption and must not be a 500 on a read surface, so every
 * lookup below answers `null` and the callers degrade rather than throw.
 */
/**
 * The stored value as one of §46's declared entity types, or `null`.
 *
 * Exported, and the one place the narrowing is written, because three other
 * maps are keyed by `AuditEntityType` and each has to answer the same question
 * of the same `text` column: the subject lookups on both sides of §21.4's line
 * (`./subjects.ts`, `./platform-subjects.ts`) and the link maps that go with
 * them. Each had its own cast, which is three chances to read an unknown type
 * as a known one; this is the rule, once (#108).
 */
export function auditEntityTypeOf(entityType: string): AuditEntityType | null {
  return Object.hasOwn(AUDIT_ENTITIES, entityType) ? (entityType as AuditEntityType) : null;
}

function entityPresentation(entityType: string): AuditEntityPresentation | null {
  const known = auditEntityTypeOf(entityType);

  return known === null ? null : AUDIT_ENTITIES[known];
}

function actionPresentation(action: string): AuditActionPresentation | null {
  return Object.hasOwn(AUDIT_ACTION_PRESENTATIONS, action)
    ? AUDIT_ACTION_PRESENTATIONS[action as AuditAction]
    : null;
}

/** What an entity type is called, or the stored value when it is unknown. */
export function auditEntityLabel(entityType: string): string {
  return entityPresentation(entityType)?.label ?? entityType;
}

/** What an action is called, or the stored value when it is unknown. */
export function auditActionLabel(action: string): string {
  return actionPresentation(action)?.label ?? action;
}

/** The action's sentence, or null when this build has no words for it. */
export function auditActionSummary(action: string): string | null {
  return actionPresentation(action)?.summary ?? null;
}

/**
 * `audit_logs.actor_role`'s platform value, restated rather than imported
 * (§21.1).
 *
 * `SUPER_ADMIN_ROLE` lives in `@/modules/auth/super-admin`, which imports
 * Clerk's *server* SDK — reaching it from here would put that SDK behind every
 * client component this file exists to serve (CODING_STANDARDS 6.6). It is a
 * string constant either way, and `platformAuditContext` is the one writer of
 * it.
 */
const PLATFORM_ACTOR_ROLE = "super_admin";

/**
 * `audit_logs.actor_role`'s value for a transition no session decided (§46,
 * #140).
 *
 * §46 asks an entry to name the actor and the role they held, and a background
 * job has neither: `actor_id` is null — the column has always allowed it, for
 * exactly this — and this is what stands in the role's place. It is a *role*
 * rather than a fake actor deliberately, because the honest answer to "who did
 * this" is "nobody", and inventing a user id to carry the capacity would put a
 * name on the platform's own timeout.
 *
 * Exported, unlike `PLATFORM_ACTOR_ROLE` above, and for the reason
 * `DOMAIN_VERIFICATION_FAILURE_VALUES` is: the module that writes it imports
 * from this one already, so the writer and the label can be one constant
 * instead of two strings that drift. The platform role cannot do the same only
 * because its home imports Clerk's server SDK.
 *
 * `scheduled_job` rather than a per-job name, because what a reader of the
 * trail needs from this column is the *capacity* — nothing was authorized, and
 * no person is answerable — and which job it was is already the action.
 */
export const SCHEDULED_JOB_ACTOR_ROLE = "scheduled_job";

/**
 * The capacity an entry recorded, in the reader's words (§46, §21.1, §21.2).
 *
 * The column is `text` and holds a snapshot rather than a reference (#103), so
 * this is a lookup over two closed sets with a fallback and not a mapped type:
 * a role Clerk carried before §21.2 named it can be on an old row, and showing
 * the key is more use than showing nothing (CODING_STANDARDS 2.1).
 *
 * The platform role is one of the two sets and is not optional. §21.4's writes
 * land in a municipality's own trail — a flag override is about San Roque, and
 * §56.1's dropped scope is filed against the municipality that invited — so a
 * tenant's reader meets `super_admin` on an ordinary entry and must be told
 * what it means rather than shown the key.
 */
export function auditActorRoleLabel(role: string): string {
  if (role === PLATFORM_ACTOR_ROLE) return "Platform Administrator";
  // Labelled rather than left to the fallback below: `scheduled_job` shown raw
  // reads as a username to somebody scanning a column of people's roles, and
  // the one thing this entry has to say is that there was no person.
  if (role === SCHEDULED_JOB_ACTOR_ROLE) return "Scheduled job";

  return Object.hasOwn(ROLE_VALUES, role) ? ROLE_VALUES[role as OrganizationRole] : role;
}

/* -------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

/**
 * The three diff columns as the repository reads them, which is all the
 * renderer needs and deliberately not the whole entry: nothing about who acted
 * or when changes how a field is labelled.
 */
export type AuditChangeSource = {
  readonly entityType: string;
  readonly action: string;
  readonly previousValues: unknown;
  readonly newValues: unknown;
  readonly changedFields: readonly string[] | null;
};

/**
 * Who the entry is being serialised for, as the one question the rendering
 * asks about them.
 *
 * A predicate rather than a `RequestContext`, so this file stays free of the
 * request: `hasPermission` lives in `@/lib/authorization/permissions` and the
 * caller composes the two (`src/app/api/audit-logs/payload.ts`).
 */
export type AuditAudience = {
  readonly holds: (permission: OrganizationPermission) => boolean;
};

/**
 * The entry's diff, labelled, typed, and no more revealing than this reader is
 * already entitled to (§46, §73; #104).
 *
 * The key list is `changed_fields` and nothing else — the row's own statement
 * of what moved — so the entry carries the changed keys and never a copy of
 * the record.
 *
 * **A key the presentation map does not know is dropped**, rather than
 * rendered under its own name, because #104's whole requirement is that a
 * reader is never shown a column name. That is a degradation with a cost worth
 * stating: an unlabelled key is *silently absent* from the entry, and no test
 * catches one. The entity types and the actions are guarded — by the mapped
 * types above and by
 * `tests/unit/audit-presentation-coverage.test.ts` — and the *fields* are not,
 * because a writer's key set is an object literal inside its own module and
 * there is nothing to enumerate it from. §39's are the exception and are
 * checked by the compiler, through `RESIDENT_FIELD_VALUES` being total over
 * `ResidentField`; the rest rest on this map being written from the writers.
 * Adding a field to a diff means adding it here in the same change.
 */
export function renderAuditChanges(
  entry: AuditChangeSource,
  audience: AuditAudience,
): RenderedAuditDiff {
  const entity = entityPresentation(entry.entityType);
  const hasPrevious = !(actionPresentation(entry.action)?.creation ?? false);

  if (entity === null || entry.changedFields === null) {
    return { hasPrevious, fields: [] };
  }

  const previousValues = asRecord(entry.previousValues);
  const newValues = asRecord(entry.newValues);

  const fields: RenderedAuditField[] = [];

  for (const field of entry.changedFields) {
    const presentation = entity.fields[field];

    if (presentation === undefined) continue;

    // The restriction is decided here, at serialisation, and the field is left
    // out of the payload entirely rather than blanked — a reader who may not
    // see it is not told that there is something not to see (§73).
    if (presentation.restrictedTo !== undefined && !audience.holds(presentation.restrictedTo)) {
      continue;
    }

    fields.push({
      field,
      label: presentation.label,
      previous: hasPrevious ? renderValue(presentation.kind, previousValues[field]) : null,
      next: renderValue(presentation.kind, newValues[field]),
    });
  }

  return { hasPrevious, fields };
}

/** A jsonb column as the flat bag of keys the diff wrote, or nothing. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * One stored value in the reader's words.
 *
 * `WITHHELD` is tested before the null check and before everything else: it is
 * the only kind whose answer does not depend on what the row holds, and
 * ordering it first is what makes that true for a row that holds a real value
 * as well as for one holding §73's marker.
 */
function renderValue(kind: AuditFieldKind, value: unknown): RenderedValue {
  if (kind.kind === "WITHHELD") {
    // `null` is still reported, because "there is no number on file" is not a
    // disclosure and is the fact §46 is recording.
    return value === null || value === undefined ? { kind: "NONE" } : { kind: "WITHHELD" };
  }

  if (value === null || value === undefined) {
    return { kind: "NONE" };
  }

  switch (kind.kind) {
    case "BOOLEAN":
      return { kind: "TEXT", text: value === true ? kind.whenTrue : kind.whenFalse };

    case "ENUM":
      return { kind: "TEXT", text: kind.values[String(value)] ?? String(value) };

    case "DATE":
      return { kind: "TEXT", text: calendarDayText(value) };

    // The same formatting the entry's own `createdAt` gets, for the same
    // reason: two times on one screen must be one calendar.
    case "TIMESTAMP":
      return { kind: "TEXT", text: instantText(value) };

    case "IDENTIFIER":
      return { kind: "IDENTIFIER", text: stringify(value) };

    case "LIST":
      if (!Array.isArray(value)) return { kind: "TEXT", text: stringify(value) };

      // An empty list is "none" and not an empty row: §53's merge writes
      // `agreedFields: []` and `resolvedCandidateIds: []` on purpose, so a
      // reader can tell "none" from "this build did not record it".
      return value.length === 0
        ? { kind: "NONE" }
        : {
            kind: "LIST",
            items: value.map((item) => kind.values?.[String(item)] ?? stringify(item)),
          };

    case "DETAILS": {
      if (typeof value !== "object" || Array.isArray(value)) {
        return { kind: "TEXT", text: stringify(value) };
      }

      const entries = Object.entries(value as Record<string, unknown>);

      // Likewise "none" rather than the literal `{}`, which is reachable:
      // §53's merge writes `chosenFrom: {}` when the two records agreed about
      // every field, and rendering the braces would be the raw storage #104
      // asks this layer to keep off the screen.
      return entries.length === 0
        ? { kind: "NONE" }
        : {
            kind: "DETAILS",
            entries: entries.map(([key, nested]) => ({
              label: kind.keys?.[key] ?? key,
              text: stringify(nested),
            })),
          };
    }

    default:
      return { kind: "TEXT", text: stringify(value) };
  }
}

/**
 * When an entry was recorded, in the municipality's own zone — the one
 * formatting of an audit timestamp in the application (§46; #106, #133).
 *
 * `Asia/Manila` rather than the reader's browser, for the reason §56's staff
 * table gives: a trail whose times shift with whoever opens it is not
 * evidence. It is the same zone §46's date filter turns a day into an instant
 * against (`auditRecordedRange`), so a reader who narrows to "the 12th" and a
 * reader reading a row's time are looking at one calendar.
 *
 * Here rather than inside the list component, because #133 gave it a second
 * reader: §54's export writes the same instant into a cell, and a file that
 * spelled the time differently from the screen it was exported from would be
 * the screen and the file disagreeing about when something happened
 * (CODING_STANDARDS 9.3). This file is the presentation layer and is pure, so
 * both a server component and a route handler may reach it
 * (CODING_STANDARDS 6.6).
 *
 * Built once at module scope, like `CALENDAR_DAY_TEXT` below:
 * `Intl.DateTimeFormat` is expensive to construct and this is on the path of
 * every row of every page and of every row of every export.
 */
const ENTRY_TIME = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila",
  dateStyle: "medium",
  timeStyle: "short",
});

/** The entry's `createdAt`, as the trail prints it — a `Date` from the
 * repository, or the ISO string a payload carries. */
export function auditEntryTimeText(at: Date | string): string {
  return ENTRY_TIME.format(typeof at === "string" ? new Date(at) : at);
}

/**
 * An instant as the trail prints it, in `Asia/Manila`.
 *
 * `verified_at` is a `timestamp`, not a `date`, so `calendarDayText` would
 * take the leading `YYYY-MM-DD` off its UTC serialization and print a check
 * that passed at 01:00 Manila as the day before (#138). An unparseable value
 * is returned verbatim rather than as "Invalid Date", which is what every
 * other renderer in this file does with a value it cannot read.
 */
function instantText(value: unknown): string {
  const raw = stringify(value);
  const at = new Date(raw);

  return Number.isNaN(at.getTime()) ? raw : ENTRY_TIME.format(at);
}

/**
 * A calendar day as a person writes it.
 *
 * Built once, and over the day rather than an instant: `date_of_birth` is a
 * `date` column and arrives out of jsonb as `YYYY-MM-DD`, so it is read at UTC
 * midnight and printed without a timezone — the conversion §39's calendar
 * spends once already happened when the day was stored
 * (`@/modules/residents/calendar`). Anything that is not a calendar day is
 * left as it was stored rather than guessed at.
 */
const CALENDAR_DAY_TEXT = new Intl.DateTimeFormat("en-PH", {
  timeZone: "UTC",
  day: "numeric",
  month: "long",
  year: "numeric",
});

const CALENDAR_DAY_PATTERN = /^(\d{4}-\d{2}-\d{2})/;

function calendarDayText(value: unknown): string {
  const raw = stringify(value);
  const day = CALENDAR_DAY_PATTERN.exec(raw)?.[1];

  if (day === undefined) return raw;

  const at = new Date(`${day}T00:00:00Z`);

  return Number.isNaN(at.getTime()) ? raw : CALENDAR_DAY_TEXT.format(at);
}

/**
 * A stored value as text, for the kinds that have no vocabulary of their own.
 *
 * `JSON.stringify` for objects and arrays rather than `String`, which would
 * render every one of them as `[object Object]` — a nested value under
 * `DETAILS` is the flag parameter an administrator typed, and showing it is
 * better than showing that there was one (CODING_STANDARDS 2.1).
 */
function stringify(value: unknown): string {
  return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}
