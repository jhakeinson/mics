import type { RESIDENT_SEXES } from "@/modules/residents/contract";
import {
  normalizeName,
  normalizePhone,
  normalizeResidentName,
} from "@/modules/residents/normalization";

import type { DuplicateScoringConfiguration } from "./configuration";
import type { DuplicateSignal, DuplicateSignalMatch } from "./contract";
import { nameSimilarity } from "./trigram";

/**
 * §42's scoring: two residents' details in, a score and the reasons out
 * (PRD §41, §42, §45; #92).
 *
 * **Pure, and free of the database, of drizzle and of zod.** This is the rule
 * that decides whether two records are the same person, so
 * CODING_STANDARDS 8.1 wants it testable without any of them —
 * `tests/unit/duplicate-scoring.test.ts` is the whole of it. Nothing here
 * reads a row, a request or a setting: the weights and the cutoff arrive as
 * the `configuration` parameter, which is the seam #98 makes settings-backed
 * (see `./configuration.ts`).
 *
 * **Both sides are normalized here, by `@/modules/residents/normalization`.**
 * That module is ADR-0007's single implementation and writing a second one is
 * the one thing this phase must not do — a record that §51's search finds and
 * §42's detection does not is exactly the failure ADR-0007 exists to prevent.
 * So this file normalizes and does not define normalization.
 *
 * **The supporting comparisons happen here rather than in SQL, and that is
 * deliberate.** The obvious reading of Phase 6's handoff is that an address
 * comparison cannot be accent-insensitive, because §51's address *search* has
 * to match an immutable index expression and `unaccent` is not immutable
 * (`residents_address_trgm_idx`). That limitation belongs to searching. By the
 * time scoring runs the query has already narrowed to a handful of rows, so
 * both sides of an address, purok or house-number comparison go through the
 * same normalization a name does — no stored normalized address column, no
 * backfill, no vacuum.
 */

/**
 * What §42 scores a pair on: §39's identity, the barangay, and the supporting
 * fields.
 *
 * The *details* and not a stored row, which is what lets the same function
 * score a registration that does not exist yet against a resident that does.
 * The optional fields are optional in §39 and absent here means the registry
 * does not know, which is why an absent value never matches another absent one
 * below.
 *
 * There is no `municipalityId`. Detection is bounded to one municipality by
 * the query's tenant predicate (§61, CODING_STANDARDS 1.2), and a scorer that
 * took one would be a second, weaker place to enforce it — the kind that
 * answers "not a duplicate" for a cross-tenant pair instead of never seeing
 * one.
 */
export type DuplicateSubject = {
  readonly firstName: string;
  readonly middleName?: string | null;
  readonly lastName: string;
  readonly suffix?: string | null;
  readonly dateOfBirth: string;
  readonly sex: (typeof RESIDENT_SEXES)[number];
  readonly barangayId: string;
  readonly purokSitio?: string | null;
  readonly houseNumber?: string | null;
  readonly street?: string | null;
  readonly additionalAddress?: string | null;
  readonly mobileNumber?: string | null;
};

/**
 * The subject's fields **a resident's own record can move** — every signal
 * §42 scores on except the barangay (#94).
 *
 * It exists so the edit path can ask "does this patch change anything
 * detection reads" without keeping a second list of §42's inputs beside this
 * one. A signal added to `scoreDuplicate` above is a field added to
 * `DuplicateSubject`, and a field added to `DuplicateSubject` is a compile
 * error here — the record is **total** over the key set, in the shape
 * `DUPLICATE_SIGNAL_LABELS` and `SEX_LABELS` are — so the trigger follows the
 * scorer rather than drifting from it.
 *
 * `barangayId` is excluded because it is not a field of the patch and cannot
 * be: §22.1 makes a record's barangay the one it was filed in, and
 * `updateResidentInput` has no key for it. A record does not move between
 * barangays through any surface this application has.
 *
 * The values are `true` and carry nothing. What is wanted is the *keys*, and a
 * record is how TypeScript is made to check that they are all of them.
 */
export type DuplicateSubjectDetail = Exclude<keyof DuplicateSubject, "barangayId">;

export const DUPLICATE_SUBJECT_DETAILS: Readonly<
  Record<DuplicateSubjectDetail, true>
> = {
  firstName: true,
  middleName: true,
  lastName: true,
  suffix: true,
  dateOfBirth: true,
  sex: true,
  purokSitio: true,
  houseNumber: true,
  street: true,
  additionalAddress: true,
  mobileNumber: true,
};

/**
 * What §42 asks for: "a similarity score and the reasons for a match".
 *
 * The reasons are a list rather than a sentence, and they carry what each was
 * worth: §43's dialog renders them for a clerk, §44's queue stores them
 * against the pair, and a reviewer reading a candidate months later has to see
 * the arithmetic and not a summary of it.
 *
 * `threshold` travels with the score because the pair of them is the fact —
 * 73 means nothing without the 70 it was measured against, and #98 makes that
 * number a municipality's to move.
 */
export type DuplicateScore = {
  readonly score: number;
  readonly threshold: number;
  readonly signals: readonly DuplicateSignalMatch[];
  /**
   * Whether the score reached the cutoff. At the threshold is a match.
   *
   * Named for the arithmetic rather than for the verdict, because the verdict
   * is not this module's: a score at the cutoff is what makes a row a
   * `PossibleDuplicate`, and detection is what turns the one into the other.
   */
  readonly reachedThreshold: boolean;
};

/**
 * Scores two residents against each other (§42).
 *
 * Symmetric in its two arguments — every comparison below is — so which of the
 * two is the registration being entered and which is the record already
 * stored makes no difference to the score. That is the same property
 * `duplicatePair` gives the candidate's identity, for the same reason: the
 * pair is one question, and it must have one answer.
 *
 * The signals are returned in `DUPLICATE_SIGNALS` order rather than in the
 * order they were evaluated, so two candidates' explanations line up when they
 * are read side by side.
 */
export function scoreDuplicate(
  subject: DuplicateSubject,
  other: DuplicateSubject,
  configuration: DuplicateScoringConfiguration,
): DuplicateScore {
  const { weights, threshold } = configuration;
  const signals: DuplicateSignalMatch[] = [];

  const fire = (signal: DuplicateSignal) => {
    signals.push({ signal, contribution: weights[signal] });
  };

  const name = nameTier(subject, other, configuration);

  if (name !== null) {
    fire(name);
  }

  const birth = dateOfBirthTier(subject.dateOfBirth, other.dateOfBirth);

  if (birth !== null) {
    fire(birth);
  }

  if (subject.barangayId === other.barangayId) {
    fire("BARANGAY");
  }

  if (subject.sex === other.sex) {
    fire("SEX");
  }

  if (sameDetail(addressLine(subject), addressLine(other))) {
    fire("ADDRESS");
  }

  if (sameDetail(comparableDetail(subject.houseNumber), comparableDetail(other.houseNumber))) {
    fire("HOUSE_NUMBER");
  }

  if (sameDetail(comparableDetail(subject.purokSitio), comparableDetail(other.purokSitio))) {
    fire("PUROK_SITIO");
  }

  if (
    sameDetail(normalizePhone(subject.mobileNumber), normalizePhone(other.mobileNumber))
  ) {
    fire("MOBILE_NUMBER");
  }

  if (sameDetail(comparableDetail(subject.middleName), comparableDetail(other.middleName))) {
    fire("MIDDLE_NAME");
  }

  const score = signals.reduce((total, match) => total + match.contribution, 0);

  return {
    score,
    threshold,
    signals,
    // At the threshold and not above it: the cutoff is the lowest score worth
    // warning about, and `>` would make the documented number one that never
    // fires — the misspelling case in `./configuration.ts` scores exactly 70.
    reachedThreshold: score >= threshold,
  };
}

/**
 * Which of the two name signals fired, or neither (§42's strongest signal,
 * ADR-0007).
 *
 * Both sides go through `normalizeResidentName`, so the comparison is over the
 * sorted tokens of all four identity fields — which is why "Dela Cruz, Juan"
 * and "Juan Dela Cruz" are an *exact* match and need no rule of their own, and
 * why #92's "a swapped first and last name is caught" is a property of the
 * normalization rather than a case here.
 *
 * Exact first, and the tiers are exclusive: an identical pair of names has a
 * similarity of 1, so testing similarity first would fire the weaker signal
 * for every exact match and quietly cost 15 points on the commonest duplicate
 * there is.
 */
function nameTier(
  subject: DuplicateSubject,
  other: DuplicateSubject,
  { nameSimilarityFloor }: DuplicateScoringConfiguration,
): DuplicateSignal | null {
  const one = normalizeResidentName(subject);
  const two = normalizeResidentName(other);

  if (one === two) {
    return "NAME_EXACT";
  }

  return nameSimilarity(one, two) >= nameSimilarityFloor ? "NAME_SIMILAR" : null;
}

/**
 * Which of the two birth-date signals fired, or neither (§42's second strong
 * signal).
 *
 * `date_of_birth` is a `date` read as `YYYY-MM-DD`, which is already its own
 * canonical form — §59 sketches a `normalized_dob` and the column comment
 * explains why it does not exist — so the exact comparison is a string
 * equality and nothing more.
 */
function dateOfBirthTier(subject: string, other: string): DuplicateSignal | null {
  if (subject === other) {
    return "DATE_OF_BIRTH_EXACT";
  }

  return transposed(subject, other) ? "DATE_OF_BIRTH_TRANSPOSED" : null;
}

/**
 * Whether one date is the other with two digits swapped — the transcription
 * error #92 names, caught rather than guessed at.
 *
 * Two shapes, both of them things people actually do and neither of them a
 * general edit distance:
 *
 * * **Adjacent digits swapped** anywhere in `YYYYMMDD`. `1990-05-12` typed as
 *   `1990-05-21` is the case, and `1990` typed as `1909` is the same slip in
 *   the year.
 * * **The day and the month exchanged**, which is not an adjacent swap and is
 *   the most common date error there is — a form filled in `MM/DD` by somebody
 *   reading `DD/MM`.
 *
 * Deliberately *not* a general edit distance or a "one digit differs" rule.
 * `1990-05-12` and `1991-05-12` differ by one digit and are two different
 * people born a year apart, which is exactly the pair a birth date is supposed
 * to separate; a transposition preserves the digits and only disturbs their
 * order, which is why it is evidence of a typing error rather than of a
 * different person.
 *
 * Both arguments come from a `date` column or from
 * `registerResidentInput`'s calendar-checked string, so they are well-formed
 * `YYYY-MM-DD`; a value that is not simply matches neither shape.
 */
function transposed(subject: string, other: string): boolean {
  const [subjectYear, subjectMonth, subjectDay] = subject.split("-");
  const [otherYear, otherMonth, otherDay] = other.split("-");

  if (
    subjectYear === otherYear &&
    subjectMonth === otherDay &&
    subjectDay === otherMonth
  ) {
    return true;
  }

  // `YYYYMMDD`, which is what an adjacent swap is looked for over: the hyphens
  // are punctuation nobody transposes, and leaving them in would make the two
  // positions either side of one look like a pair that could be swapped.
  const digits = subject.replaceAll("-", "");
  const against = other.replaceAll("-", "");

  if (digits.length !== against.length) {
    return false;
  }

  for (let at = 0; at + 1 < digits.length; at += 1) {
    const swapped = `${digits.slice(0, at)}${digits[at + 1]}${digits[at]}${digits.slice(at + 2)}`;

    if (swapped === against) {
      return true;
    }
  }

  return false;
}

/**
 * §39's address below the barangay, as one comparable line.
 *
 * The street and whatever was written under it, normalized together rather
 * than compared field by field: a clerk who typed "Rizal St" into `street` and
 * a colleague who typed it into `additionalAddress` wrote the same address,
 * and two separate signals would score that pair as agreeing on nothing. The
 * house number and the purok are their own signals because §42 lists them
 * separately and they are the parts a person quotes on their own.
 *
 * `normalizeName` and not a normalizer written here — ADR-0007 has one
 * implementation and this phase does not add a second. Sorting the tokens is
 * the right behaviour for an address as well as for a name: "123 Rizal St" and
 * "St Rizal 123" are one place written two ways, and the accent and
 * punctuation folding is the same folding §51 needs and cannot have on the
 * search side.
 */
function addressLine(resident: DuplicateSubject): string | null {
  return comparableDetail(
    [resident.street, resident.additionalAddress]
      .filter((part): part is string => typeof part === "string")
      .join(" "),
  );
}

/** One optional §39 detail, normalized for comparison, with "nothing was
 * written" as `null`. */
function comparableDetail(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = normalizeName(value);

  return normalized.length === 0 ? null : normalized;
}

/**
 * Whether two optional details agree — and never when either is absent.
 *
 * Two records with no purok recorded do not "have the same purok": the
 * registry knows nothing about either, and treating an absence as agreement
 * would give every sparsely-filled record a free supporting signal against
 * every other. §39 makes these fields optional precisely because a clerk is
 * not always told, so an unknown must score nothing in both directions.
 */
function sameDetail(subject: string | null, other: string | null): boolean {
  return subject !== null && other !== null && subject === other;
}
