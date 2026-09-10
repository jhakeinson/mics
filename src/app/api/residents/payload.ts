// The narrow file rather than `@/modules/residents`, which re-exports the
// repository and the database client with it. The type is erased, so the
// barrel would compile — but the registration form imports this file for
// `ResidentPayload`, and `tests/unit/client-server-boundary.test.ts` only
// scans files carrying the `"use client"` directive, so a value import added
// here later would reach the browser bundle and fail `pnpm build` outside the
// pull-request gate (CODING_STANDARDS 6.6).
import type { ResidentClassification } from "@/modules/residents/classification";
import type { ResidentRecord } from "@/modules/residents/repository";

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
  "createdAt" | "updatedAt" | "mobileNumber"
> & {
  createdAt: string;
  updatedAt: string;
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
  const { mobileNumber, createdAt, updatedAt, ...rest } = record;

  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    classification,
    // Spread of an empty object, so the key is absent rather than present and
    // undefined: `JSON.stringify` drops an undefined value, but the type would
    // still say the field was part of this response.
    ...(mobileNumberVisible ? { mobileNumber } : {}),
  };
}
