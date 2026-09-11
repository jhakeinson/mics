import {
  DUPLICATE_SIGNALS,
  type DuplicateSignal,
  type DuplicateSignalMatch,
} from "@/modules/duplicates/contract";

/**
 * §42's signals as the sentences a clerk reads — "the reasons for a match",
 * in the language they can act on (PRD §42, §43, §7's story 3; #93).
 *
 * §42 asks the system to *explain* a match, and §43 draws a dialog with no
 * number on it. A score is the arithmetic that raised the candidate and is not
 * a reason: "87%" tells a clerk nothing they can check against the person
 * standing in front of them, whereas "the date of birth differs by two swapped
 * digits" tells them exactly what to ask. So the score and the threshold do
 * not reach the screen at all, although both travel on the payload and both
 * are stored against the pair — #95's review queue and §46's trail are where a
 * number is the right answer.
 *
 * A **total record** over the contract's own tuple, so a signal added to §42
 * is a compile error here rather than a match that appears on screen with no
 * explanation beside it — which is precisely what §42's "explain the reasons"
 * rules out. Types and a tuple from the duplicates module's pure contract and
 * nothing else, so `"use client"` code may import this (CODING_STANDARDS 6.6).
 *
 * A file of its own rather than an entry in `./labels.ts`, because these are
 * the *duplicates* module's vocabulary rather than the resident record's:
 * #94's edit form and #95's queue both explain a match and neither is a page
 * about §39's fields.
 */

export const DUPLICATE_SIGNAL_LABELS: Readonly<Record<DuplicateSignal, string>> = {
  // The two name tiers are worded as the different facts they are, which is
  // why `DUPLICATE_SIGNALS` carries two entries rather than one variable one:
  // "the same name" and "a name close to it" lead a clerk to different
  // questions.
  NAME_EXACT: "The name is an exact match",
  NAME_SIMILAR: "The name is very similar",
  DATE_OF_BIRTH_EXACT: "The date of birth is the same",
  // Named as the transcription error it is, rather than as "the dates are
  // similar": a clerk who is told which mistake the system suspects can check
  // the birth certificate for it.
  DATE_OF_BIRTH_TRANSPOSED: "The date of birth has two digits swapped",
  BARANGAY: "The record is in the same barangay",
  SEX: "The sex is the same",
  ADDRESS: "The address is the same",
  HOUSE_NUMBER: "The house number is the same",
  PUROK_SITIO: "The purok or sitio is the same",
  MOBILE_NUMBER: "The mobile number is the same",
  MIDDLE_NAME: "The middle name is the same",
};

/**
 * The reasons one candidate matched, in the order §42 lists its signals.
 *
 * Ordered by `DUPLICATE_SIGNALS` rather than by contribution, so the strong
 * signals lead and two candidates give their reasons in the same order —
 * a list that reshuffled per candidate would be read as a ranking that is not
 * there. The scorer already returns them in this order; sorting here is what
 * keeps that true of a stored explanation too, which is read back from a
 * `jsonb` column whose order nothing enforces (#95).
 *
 * The contribution is dropped on purpose. It is what makes a stored
 * explanation survive #98 moving the weights, and it is not a reason.
 */
export function duplicateMatchReasons(
  signals: readonly DuplicateSignalMatch[],
): readonly string[] {
  const matched = new Set(signals.map((match) => match.signal));

  return DUPLICATE_SIGNALS.filter((signal) => matched.has(signal)).map(
    (signal) => DUPLICATE_SIGNAL_LABELS[signal],
  );
}

/**
 * What continuing past the warning actually does, said before it is done
 * (PRD §44, §7's stories 4 and 18; #92, #93).
 *
 * The sentence `settledByProceeding` exists for. #92 records a pair reaching
 * outside the actor's own barangay as `PENDING`, with nobody's name on it,
 * however firmly the clerk pressed "this is a different person" — neither
 * barangay owns such a pair alone, so it goes to §44's review in front of the
 * reader who can see both ends of it. A dialog answering "dismissed, you will
 * not be asked again" would therefore be telling them something the database
 * did not do, which is the one thing this warning must never say.
 *
 * The three cases are worded separately rather than hedged into one, because a
 * clerk acting on a mixed list needs to know *which* half they settled.
 *
 * "Continuing" rather than "Registering", so the same sentence is true on
 * #94's edit form: what it describes is the fate of the pairs, which is the
 * same whichever write raised them.
 *
 * Takes the one field it reads rather than the payload type, so it is pure
 * data in and a string out — and so a caller cannot hand it a candidate whose
 * decision has not been made.
 */
export function proceedingNotice(
  candidates: readonly { readonly settledByProceeding: boolean }[],
): string {
  const settled = candidates.filter(
    (candidate) => candidate.settledByProceeding,
  ).length;
  const referred = candidates.length - settled;

  if (referred === 0) {
    return settled === 1
      ? "Continuing records the two as different people, so you will not be warned about this pair again."
      : "Continuing records these as different people, so you will not be warned about these pairs again.";
  }

  if (settled === 0) {
    return referred === 1
      ? "Continuing does not settle this match: the record is in another barangay, so the pair goes to the municipality's duplicate review."
      : "Continuing does not settle these matches: the records are in other barangays, so the pairs go to the municipality's duplicate review.";
  }

  return referred === 1
    ? `Continuing settles ${settled} of these matches. The other is in another barangay, so it goes to the municipality's duplicate review instead.`
    : `Continuing settles ${settled} of these matches. The other ${referred} are in other barangays, so they go to the municipality's duplicate review instead.`;
}
