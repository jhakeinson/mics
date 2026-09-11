// The narrow file rather than `@/modules/residents`, which re-exports the
// repository and the database client with it. The type is erased, so the
// barrel would compile — but the registration form imports this file for
// `ResidentPayload`, and `tests/unit/client-server-boundary.test.ts` only
// scans files carrying the `"use client"` directive, so a value import added
// here later would reach the browser bundle and fail `pnpm build` outside the
// pull-request gate (CODING_STANDARDS 6.6).
import type { PossibleDuplicate } from "@/modules/duplicates/contract";
import type { ResidentClassification } from "@/modules/residents/classification";
import type {
  ResidentListRow,
  ResidentRecord,
} from "@/modules/residents/repository";

/**
 * §47's archival on the wire: that the record is out of circulation, who took
 * it out, when, and why (#97).
 *
 * One nullable object rather than three nullable fields, as the record type it
 * is built from — `null` is a resident in the register, and anything else is
 * all three facts together, which is what §47 says the columns mean
 * (CODING_STANDARDS 4.5). A consumer therefore asks one question rather than
 * three that can disagree, and the page's banner is `archived !== null`.
 *
 * It travels to **every reader the record travels to**, without a permission of
 * its own, and that is #97's decision rather than an omission: the record's
 * page opens to exactly the readers who could already list it, and a page that
 * showed an archived record while withholding why it was archived would be the
 * one reading the whole mechanism exists to provide.
 *
 * `by` is the archiver's Clerk user id — the identifier §56's roster prints —
 * because §16.2's mirror carries no name. `null` when their membership has
 * since gone away; §46's trail still holds the detail either way.
 *
 * `at` is serialized here rather than left to `Response.json` to turn a `Date`
 * into a string behind the type's back, for the reason the two timestamps below
 * are.
 */
export type ResidentArchivalPayload = {
  at: string;
  by: string | null;
  reason: string | null;
};

/**
 * What the registry puts on the wire (PRD §39; #73).
 *
 * No `municipalityId`. Every record in a response belongs to the hostname's
 * tenant, there was no parameter that could have named another, and echoing an
 * id back would suggest there had been (§14, CODING_STANDARDS 1.1).
 *
 * `barangayId` and `barangayName` do travel, and they are a different case:
 * the barangay is a fact about the record rather than about the request. A
 * municipal reader sees residents across several, and a barangay employee's
 * own page has to show which unit the record was filed in — which is the
 * confirmation §7's story 2 asks for, given that nothing let them choose it.
 *
 * The normalized columns never travel. They are ADR-0007's matching machinery,
 * not facts about the resident, and publishing them would publish the shape of
 * the duplicate rule.
 *
 * **`merged_into_id` does not travel either, and its absence is the contract
 * rather than an omission** (#96, ADR-0006). §44's merge withdraws the
 * absorbed record and leaves the pointer that keeps its id resolving, and the
 * route resolves it: `GET /api/residents/<merged id>` answers with the
 * *survivor*, so no consumer ever holds a payload whose pointer is set. A
 * field for it would be a field that is null in every response anybody can
 * observe, inviting a consumer to branch on the one state it cannot reach —
 * and a caller that wants to know whether an id was followed compares the
 * answer's own `id` with the one it asked about, which cannot go stale.
 *
 * The timestamps are serialized here rather than left to `Response.json` to
 * turn a `Date` into a string behind the type's back — the payload type is
 * what a caller parses, so it says string. `dateOfBirth` is already a string:
 * it is a calendar date, not an instant (see the column).
 *
 * `classification` is §40's four derived facts, stored nowhere and computed
 * on the way out (ADR-0020). It travels on the payload rather than being
 * derived by the page because the thresholds are the municipality's and live
 * in the database, while a page reads through `serverApiFetch` and queries
 * nothing of its own (ADR-0001, ADR-0004) — so every consumer reads one
 * answer instead of each computing its own.
 */
export type ResidentPayload = Omit<
  ResidentRecord,
  "createdAt" | "updatedAt" | "mobileNumber" | "archived" | "mergedIntoId"
> & {
  createdAt: string;
  updatedAt: string;
  /** §47's archival, or `null` for a record in circulation — see
   * `ResidentArchivalPayload` (#97). */
  archived: ResidentArchivalPayload | null;
  /**
   * §51's "mobile number where permitted", expressed as an optional property
   * rather than a nullable one.
   *
   * Optional is the whole point. A caller who may not see it gets a payload
   * with **no such key** — not `null`, which would be the system asserting
   * that this resident has no mobile number, and not `""`, which would be the
   * same lie in another spelling. The two states a permitted caller can
   * observe, "there is none" and "here it is", stay distinguishable from the
   * third, "you are not entitled to know" (§73, CODING_STANDARDS 7.2).
   */
  mobileNumber?: string | null;
  /**
   * §40's derived age, age group, minor status and senior citizen status, as
   * of the day the response was built.
   *
   * Not optional and not nullable: every resident has a `date_of_birth`, so
   * there is always a classification, and a caller entitled to the record is
   * entitled to the reading. `asOf` inside it is the day it was derived on —
   * on the wire so a consumer can tell which day an answer belongs to, and on
   * the page so a person can.
   */
  classification: ResidentClassification;
};

/**
 * A record as one caller may see it.
 *
 * `mobileNumberVisible` is passed in rather than decided here: the decision is
 * `./authorize.ts`'s `maySeeMobileNumber`, which reads §21.3, and a payload
 * builder that read a permission itself would be a second place the rule
 * lived. The argument is required, so a new surface cannot serialize a
 * resident without answering the question (CODING_STANDARDS 1.6).
 *
 * `classification` is passed in for the same shape of reason and a different
 * one. §40's thresholds are the municipality's and live in `system_settings`,
 * so a builder that derived the reading itself would need a tenant and a
 * database — and would reach for them once per resident, which is exactly
 * what #77's page of rows must not do. Handed in, it forces the caller to
 * resolve one basis per request (`resolveClassificationBasis`) and apply it
 * per row (`classifyOnBasis`), and it keeps this file free of any value
 * import at all, which is what the note at the top is about.
 */
export function residentPayload(
  record: ResidentRecord,
  {
    mobileNumberVisible,
    classification,
  }: {
    mobileNumberVisible: boolean;
    classification: ResidentClassification;
  },
): ResidentPayload {
  // `mergedIntoId` is bound only to keep it out of `rest`, which the `void`
  // below states rather than leaving to a reader: the type above says why §44's
  // pointer does not travel.
  const { mobileNumber, createdAt, updatedAt, archived, mergedIntoId, ...rest } =
    record;

  void mergedIntoId;

  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    // Null stays null and is not spread away: unlike the mobile number, the
    // absence of an archival is a *fact about the record* rather than a
    // withheld one, so the key is always present and its value says which.
    archived:
      archived === null
        ? null
        : { at: archived.at.toISOString(), by: archived.by, reason: archived.reason },
    classification,
    // Spread of an empty object, so the key is absent rather than present and
    // undefined: `JSON.stringify` drops an undefined value, but the type would
    // still say the field was part of this response.
    ...(mobileNumberVisible ? { mobileNumber } : {}),
  };
}


/**
 * What `POST /api/residents` answers with (PRD §43, §45; #92).
 *
 * A discriminated union, because §45's workflow has two endings and only one
 * of them is a record: a registration either saves, or it comes back with the
 * residents it may already be and the reasons for each, having written
 * nothing. `outcome` is what a caller branches on, and both arms are `data` on
 * a successful response rather than one of them being an error — §43 makes the
 * system "assist rather than blindly reject", and a possible duplicate is a
 * question for the clerk rather than something having gone wrong. It could not
 * travel as an error in any case: §85's body is a code, a message, a
 * correlation id and field errors, with nowhere for a list of records to go.
 *
 * The status codes still differ, because the *HTTP* facts differ: `201` with a
 * `Location`-worthy record when one was created, and `200` when the request
 * was understood, processed and answered without creating anything.
 *
 * `candidates` carries the duplicates module's own `PossibleDuplicate` — the
 * score, the threshold, the signals and §43's identifying details, exactly as
 * the scoring produced them — with the two answers §43's dialog cannot work
 * out for itself added beside it (`PossibleDuplicatePayload`). None of it
 * needs converting: it holds no `Date`, and §73's minimization was applied
 * when the candidate was built (`DuplicateCandidateResident`).
 */
export type ResidentRegistrationPayload =
  | { outcome: "REGISTERED"; resident: ResidentPayload }
  | {
      outcome: "DUPLICATES_FOUND";
      candidates: readonly PossibleDuplicatePayload[];
    };

/**
 * What a correction answers with (PRD §39, §42, §43, §46; #74, #94).
 *
 * `ResidentRegistrationPayload`'s shape and deliberately not a variation on it:
 * since #94 an edit has the same two endings a registration has — the record,
 * or the residents it may already be and the reasons for each, having written
 * nothing — and §43's dialog is the same dialog. A caller that branches on
 * `outcome` for a registration branches on it identically here, which is what
 * lets one component serve both forms.
 *
 * Both arms are `200`, which is the one place the two differ. A registration
 * answers `201` when it creates, because a resource came into existence; a
 * correction changes one that already did, so there is no second status to
 * tell apart from the warning's.
 *
 * `candidates` carries the duplicates module's own `PossibleDuplicate` with
 * §43's two authorization answers beside it, exactly as the registration's
 * does — see `PossibleDuplicatePayload`, where both are argued.
 */
export type ResidentUpdatePayload =
  | { outcome: "UPDATED"; resident: ResidentPayload }
  | {
      outcome: "DUPLICATES_FOUND";
      candidates: readonly PossibleDuplicatePayload[];
    };

/**
 * One possible duplicate as the clerk who was warned about it may act on it
 * (§42, §43, §21.3, §22.1; #92, #93).
 *
 * Two booleans on top of the module's `PossibleDuplicate`, and both are
 * *authorization read back to the caller* rather than facts about the record.
 * They are answered on the server for the reason `mobileNumberVisible` is: the
 * dialog is `"use client"` code that knows the candidate's barangay id and
 * nothing whatever about the actor's scope or §21.3's matrix, and a browser
 * that compared two ids to decide either question would be a second, weaker
 * copy of a rule that lives here.
 *
 * Neither is enforcement. `/residents/[id]` refuses a reader out of scope on
 * its own predicate, and `recordDuplicateDecisions` decides the candidate's
 * status from the actor's own context whatever a body says
 * (CODING_STANDARDS 1.6). What they buy is a dialog that is *honest*: no link
 * that ends in a refusal, and no sentence claiming a clerk settled a pair the
 * database is still holding for review.
 */
export type PossibleDuplicatePayload = PossibleDuplicate & {
  /**
   * Whether this caller may open that record's page — §43's "View existing
   * record", offered or absent.
   *
   * Absent rather than disabled for a candidate in another barangay: §42 makes
   * the barangay a signal and not a filter, so the match is real and is shown
   * in full, but that page is not this clerk's to read. The barangay stays on
   * screen either way, because it is what tells them whose record it is to
   * correct.
   */
  readonly readable: boolean;
  /**
   * Whether proceeding past it settles the pair, or merely files it (§44,
   * §7's story 18).
   *
   * `false` is a candidate outside the actor's scope: #92 records such a pair
   * `PENDING` with nobody's name on it, however firmly the clerk pressed "this
   * is a different person", because neither barangay owns it alone. A
   * municipality-wide editor's scope holds both records, so for them it is
   * `true` and their decision is not constrained by a barangay (#94). The
   * dialog reads this to say so — the whole point of carrying it is that the
   * copy under the button must be true of what the write actually did
   * (`@/modules/duplicates/decision`).
   */
  readonly settledByProceeding: boolean;
};

/**
 * A candidate as one caller may act on it.
 *
 * The two decisions are handed in rather than taken here, for
 * `residentPayload`'s reason and this file's: the answers come from §21.3's
 * matrix and from the duplicates module's own predicate, and a builder that
 * reached for either would be a second place those rules lived — and would
 * cost this file its property of importing no value at all (see the note at
 * the top). Both arguments are required, so a surface that serializes a
 * candidate cannot avoid answering them (CODING_STANDARDS 1.6).
 */
export function possibleDuplicatePayload(
  candidate: PossibleDuplicate,
  {
    readable,
    settledByProceeding,
  }: { readable: boolean; settledByProceeding: boolean },
): PossibleDuplicatePayload {
  return { ...candidate, readable, settledByProceeding };
}

/**
 * One row of §50's table on the wire (#77).
 *
 * The repository's row plus §40's reading of it, and nothing else. It is not
 * a `ResidentPayload` with fields removed: it is a different and smaller
 * thing, because §50's columns are fewer than §39's fields and a list is the
 * last place a contact detail or an address should travel to be hidden by CSS
 * (§73). A caller who wants the record opens the record.
 *
 * There is therefore no `mobileNumber` here and no question for
 * `maySeeMobileNumber` to answer — §51's "where permitted" is the resident's
 * own page's, one record at a time. #79 adds column *visibility*, which is
 * the browser choosing among the columns below and never a request for more
 * of them.
 */
export type ResidentListItemPayload = ResidentListRow & {
  /**
   * §40's derived age, age group, minor status and senior citizen status, as
   * of the day the response was built (ADR-0020, #75).
   *
   * Derived once per request for the whole page and applied per row, never
   * resolved per row: the thresholds are the municipality's and live in
   * `system_settings`, so a per-row derivation would be a settings query per
   * resident. `residentListPayload` below is what enforces that, by taking
   * the basis rather than reaching for one.
   */
  classification: ResidentClassification;
};

/**
 * What `GET /api/residents` answers with: one page, how many rows the query
 * matched, and the window it actually used (§50, §82).
 *
 * `limit` and `offset` are echoed back from the repository's answer rather
 * than from the request, because they can differ: a page size above §82's
 * ceiling is refused by the contract and falls back to the ordinary page, so
 * a caller that asked for a thousand rows is served twenty and these say so.
 * The pagination control renders "showing 21–40 of 137" from them, and
 * reading them off the request instead would eventually describe a page
 * nobody was served.
 */
export type ResidentListPayload = {
  residents: ResidentListItemPayload[];
  total: number;
  limit: number;
  offset: number;
  /**
   * The barangays this reader may narrow the registry to — §52's barangay
   * filter's own vocabulary (#79).
   *
   * **Empty for an actor whose scope is one barangay**, and that is the whole
   * of §52's "barangay users are automatically restricted to their barangay"
   * said on the wire: there is no barangay for them to choose between, so they
   * are offered none and the screen renders no selector. It is not the
   * enforcement — the repository's predicate is, and it holds whatever this
   * list says (CODING_STANDARDS 1.6).
   *
   * **On the registry's own answer rather than read from §55's roster route.**
   * Which barangays a reader may filter to is a question about the registry,
   * so it is governed by the registry's own permission — `org:resident:read`
   * with a municipality-wide scope, which is §78's municipal employee. That
   * role holds no `org:barangay:read` in §21.3's matrix, so a page fetching
   * `/api/barangays` for the selector would be refused for exactly the actor
   * §52 is written for, and would leave them a control with nothing in it. It
   * discloses nothing further either way: every row of every page already
   * carries its `barangayName` to this same reader.
   *
   * An id and a name and no more, which is what a selector needs (§73). §55's
   * roster carries the PSGC code, the status, the address and the contact
   * details, and none of them belong in the answer to "which barangays may I
   * filter by".
   */
  barangays: ResidentFilterBarangayPayload[];
};

/** One option of §52's barangay filter: the id the address carries and the
 * name a person reads (#79). */
export type ResidentFilterBarangayPayload = {
  id: string;
  name: string;
};

/**
 * One row as a caller sees it, classified against the basis the handler
 * resolved.
 *
 * `residentPayload`'s shape, for `residentPayload`'s reason: the
 * classification is handed in rather than derived, so nothing here needs a
 * tenant or a database and this file keeps its property of importing no value
 * at all (see the note at the top). Applied to a page of rows it forces the
 * caller to resolve **one** basis per request and map it — which is what
 * keeps every age on one page an age on the same day, and what keeps a page
 * of residents from becoming a page of settings queries (ADR-0020).
 *
 * A row and not a page, because the mapping is one line at the call site and
 * a function that took the whole page would be a second place the "one basis"
 * rule lived.
 */
export function residentListItemPayload(
  row: ResidentListRow,
  { classification }: { classification: ResidentClassification },
): ResidentListItemPayload {
  return { ...row, classification };
}
