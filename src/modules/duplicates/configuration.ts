import { z } from "zod";

import { RESIDENT_NAME_SIMILARITY_THRESHOLD } from "@/modules/residents/search";

import { DUPLICATE_SIGNALS, type DuplicateSignal } from "./contract";

/**
 * The one place §42's numbers are written down, and the argument for each
 * (PRD §42; #92, #98).
 *
 * §42 names the signals and no numbers at all, so this ticket picks the
 * initial ones — and picking them is a judgement that has to be readable,
 * because the first thing a municipality will want to do with duplicate
 * detection is tune it. Every number below carries the reasoning that produced
 * it; a number moved without moving its reasoning is a regression nobody can
 * review.
 *
 * **Nothing in `./scoring.ts` reads a literal.** The scorer takes a
 * `DuplicateScoringConfiguration` and derives every contribution and every
 * comparison from it, which is the seam #98 layers municipality → platform →
 * compiled-in over, exactly as `@/modules/residents/thresholds` already does
 * for §40's two ages. That ticket is small if the configuration is an
 * argument and a rewrite if it is a constant reached for — so `DEFAULT_…`
 * below is the *last* layer and never the only one.
 *
 * Pure: this file reads no setting, no environment variable and no row. It is
 * a table of numbers, the paragraphs that justify them, and — since #98 — the
 * single declaration of what a valid number is, which the read path parses a
 * stored row through and the write path refuses an administrator by. Two
 * copies would drift, and the drift has a direction that matters: a value the
 * write accepted and the read rejects is a municipality whose configured
 * tuning silently does nothing (`@/modules/residents/classification` states
 * the same argument for §40's ages).
 */

/**
 * §42's signals with what each is worth, plus the cutoff and the floor the
 * name comparison uses.
 *
 * Weights per signal rather than one "strong/supporting" split, because §42's
 * two groups are not two values: a matching mobile number is worth more than a
 * matching purok, and both are supporting.
 *
 * **Whole numbers, deliberately.** A score is the sum of the weights that
 * fired, and integers sum exactly — so "this supporting signal moved the score
 * by its documented weight" is an equality a unit test can assert rather than
 * a comparison against an epsilon, and two scores are ordered in §44's queue
 * without a floating-point tie that depends on the order the signals were
 * added in. They read as points out of `maximumDuplicateScore` below, which is
 * what a surface renders a percentage from if it wants one.
 */
export type DuplicateScoringConfiguration = {
  readonly weights: Readonly<Record<DuplicateSignal, number>>;
  /** The score at or above which a pair is a possible duplicate. */
  readonly threshold: number;
  /**
   * How similar two normalized names must be for `NAME_SIMILAR` to fire
   * (ADR-0007).
   *
   * The same trigram similarity §51's search compares on, and it must not drop
   * below `RESIDENT_NAME_SIMILARITY_THRESHOLD`: that constant is the floor the
   * *retrieval* query uses, and a scorer willing to accept a name the query
   * never fetched would be a rule with no rows to apply it to. ADR-0007's
   * whole point is that a record search can find is a record detection can
   * match; this is the direction of that statement that has a number in it.
   * `tests/unit/duplicate-scoring.test.ts` pins the relationship.
   */
  readonly nameSimilarityFloor: number;
};

/**
 * §42's initial weights (#92), and why each is the number it is.
 *
 * The scale is arbitrary and the *ratios* are not, which is why the total is a
 * round 112 rather than a round 100: fixing the total would have meant
 * choosing weights to make a sum come out, and the argument for each signal is
 * about what it is worth next to the others.
 *
 * Two properties of the set are load-bearing and are asserted by
 * `tests/unit/duplicate-scoring.test.ts`, because both would break silently:
 *
 * 1. **No combination without a name signal can reach the threshold.** The
 *    everything-but-the-name total is 67, below the cutoff of 70. That is what
 *    makes the retrieval query correct: it narrows by name similarity alone
 *    (`findSimilarResidents`), and a scoring configuration that could reach
 *    the threshold without a name would be one where the rows that would have
 *    scored were never fetched — detection silently missing matches, with
 *    nothing failing.
 * 2. **An exact match on §42's three strong signals clears the threshold on
 *    its own**: 45 + 30 + 10 = 85. A duplicate that agrees on name, birth date
 *    and barangay must be warned about with no supporting signal's help, which
 *    is the criterion #92 states first.
 */
export const DEFAULT_DUPLICATE_WEIGHTS: Readonly<Record<DuplicateSignal, number>> = {
  /**
   * The heaviest single signal, because the normalized name is the one field
   * §42 calls strong that a clerk cannot get right by accident: ADR-0007
   * already folded away the spellings, the accents, the punctuation and the
   * field order, so two records agreeing here agree on the name itself and not
   * on how it was typed. A swapped first and last name normalizes to this
   * same value, which is why #92's "swapped first/last name is caught" needs
   * no signal of its own.
   */
  NAME_EXACT: 45,
  /**
   * Two thirds of an exact match. Enough that a near name plus an exact birth
   * date and the same barangay (30 + 30 + 10 = 70) is a warning, because that
   * is the misspelled re-registration this feature exists for; and little
   * enough that a near name and everything *except* the birth date stays below
   * the cutoff, because "Cruz" is similar to "Cruzat" at this floor and a
   * municipality is full of neighbours who share a barangay, a sex and a
   * street.
   */
  NAME_SIMILAR: 30,
  /**
   * §42's second strong signal, and second heaviest for a reason worth stating:
   * a birth date is the field a duplicate is most likely to agree on *and* the
   * field two different people are least likely to share. ADR-0006 is the
   * reason it is not more than that — namesakes born on the same day in one
   * barangay are real people, so this may not be able to carry a match alone.
   */
  DATE_OF_BIRTH_EXACT: 30,
  /**
   * A transcription error, worth well over half an exact match. `1990-05-12`
   * entered as `1990-05-21` is the single most common way a re-registration
   * escapes exact matching, and the arithmetic is deliberate: an exact name in
   * the same barangay with a transposed date scores 45 + 18 + 10 = 73 and is
   * warned about. Not so much that it competes with an exact date — a
   * transposition is a guess about what somebody meant, and a guess is worth
   * less than a fact.
   */
  DATE_OF_BIRTH_TRANSPOSED: 18,
  /**
   * §42's third strong signal, weighted like a supporting one, and that is the
   * §42 reading rather than a departure from it: a barangay has thousands of
   * residents, so sharing one is weak evidence on its own. What makes it
   * *strong* in §42's sense is that detection reaches across barangays at all
   * — §7's story 18 — so this is the signal that separates "the same person
   * registered twice at the same desk" from "a person who may have moved".
   */
  BARANGAY: 10,
  /**
   * Half the population, so agreeing on it is barely evidence — but
   * *disagreeing* on it is what keeps a father and daughter with the same name
   * and address below the cutoff, which is the work this weight actually does.
   */
  SEX: 5,
  /**
   * The street and whatever was written under it, normalized on both sides in
   * application code. Worth more than the house number and the purok
   * individually because it is the most specific line of §39's address, and
   * less than the mobile number because two households on one street is
   * ordinary.
   */
  ADDRESS: 4,
  /** Specific, but short and frequently repeated — "12" is a hundred houses. */
  HOUSE_NUMBER: 3,
  /** A purok holds a few dozen households, so it narrows but does not identify. */
  PUROK_SITIO: 3,
  /**
   * The heaviest supporting signal by some distance, because a mobile number
   * is nearly an identifier: §51 already treats it as a way to find one
   * person. It is not heavier still because a household shares a number, and
   * ADR-0006's namesakes are usually in one household.
   */
  MOBILE_NUMBER: 8,
  /**
   * §42 lists the middle name as supporting even though the full normalized
   * name already contains it, and both facts are right: the name signal is
   * over the sorted tokens of all four identity fields, so a record whose
   * middle name was never asked for still matches one that has it — this is
   * the weight that distinguishes those two records from two that agree on it
   * outright.
   */
  MIDDLE_NAME: 4,
};

/**
 * The cutoff a pair has to reach to be worth interrupting a clerk for (#92).
 *
 * 70 of a possible 112, chosen against the four cases #92's acceptance
 * criteria name and checked by `tests/unit/duplicate-scoring.test.ts`:
 *
 * * the same person registered twice — name, birth date and barangay all
 *   exact — scores 85 and is warned about with nothing else agreeing;
 * * a misspelling of the same person — similar name, exact birth date, same
 *   barangay — scores exactly 70 and is warned about, which is the case that
 *   sets the number;
 * * a transposed birth date under an exact name in the same barangay scores 73
 *   and is warned about;
 * * two genuinely different people with similar names who share a barangay, a
 *   sex and an address — 30 + 10 + 5 + 4 + 3 + 3 = 55 — are not.
 *
 * **Which way to move it, if it moves.** Raising it trades warnings for
 * missed duplicates; lowering it trades a clerk's attention for recall. §41
 * calls duplicate prevention a core feature and §43 makes the system "assist
 * rather than blindly reject", so a false warning costs one dismissal and a
 * missed duplicate costs a merge later — the bias is towards warning. Whoever
 * moves it should leave the case that made them, as the four above do.
 */
export const DEFAULT_DUPLICATE_THRESHOLD = 70;

/**
 * §42's defaults as one value: the last layer of #98's resolution, and the
 * only layer until #98 lands.
 *
 * Named `DEFAULT_` and exported as a whole object so a caller passes *a*
 * configuration rather than assembling one from three constants — which is
 * what makes the municipality-backed configuration #98 resolves a drop-in
 * substitution at every call site rather than a search for reads of three
 * separate names.
 */
export const DEFAULT_DUPLICATE_SCORING: DuplicateScoringConfiguration = {
  weights: DEFAULT_DUPLICATE_WEIGHTS,
  threshold: DEFAULT_DUPLICATE_THRESHOLD,
  nameSimilarityFloor: RESIDENT_NAME_SIMILARITY_THRESHOLD,
};

/**
 * §42's two pairs of signals that cannot both fire, as `./scoring.ts` fires
 * them (#92, #98).
 *
 * `DUPLICATE_SIGNALS` splits §42's name and birth date into a strong and a
 * weaker tier each, and `nameTier` and `dateOfBirthTier` return one signal or
 * neither — two names are the same string or they are merely similar, never
 * both. Anything that adds weights up has to know that, or it computes a score
 * no pair of residents could ever have.
 *
 * Declared here rather than inferred from the scorer because it is a property
 * of §42's reading, and `tests/unit/duplicate-scoring.test.ts` already pins
 * the exclusivity itself — this is the same fact, in the form arithmetic can
 * use.
 */
const EXCLUSIVE_SIGNAL_TIERS: readonly (readonly DuplicateSignal[])[] = [
  ["NAME_EXACT", "NAME_SIMILAR"],
  ["DATE_OF_BIRTH_EXACT", "DATE_OF_BIRTH_TRANSPOSED"],
];

/**
 * The largest score a configuration can actually produce (#98).
 *
 * Not the sum of every weight: the tiers above are exclusive, so the most a
 * pair can score is every independent signal plus the heavier end of each
 * tier. §42's defaults total 160 added up naively and 112 like this, and 112
 * is the number `DEFAULT_DUPLICATE_THRESHOLD` is argued out of — the naive
 * total would say a cutoff of 130 is reachable when nothing could ever reach
 * it.
 *
 * A function of the weights rather than a constant, because the weights move —
 * that is #98's whole subject. It is what a percentage on a surface would be
 * out of, and it is what makes a threshold *reachable*: a cutoff above it is a
 * municipality that has quietly switched detection off, which
 * `unreachableDuplicateThreshold` refuses on the way in.
 */
export function maximumDuplicateScore(
  weights: Readonly<Record<DuplicateSignal, number>>,
): number {
  const tiered = new Set(EXCLUSIVE_SIGNAL_TIERS.flat());

  const independent = DUPLICATE_SIGNALS.filter((signal) => !tiered.has(signal)).reduce(
    (total, signal) => total + weights[signal],
    0,
  );

  return EXCLUSIVE_SIGNAL_TIERS.reduce(
    (total, tier) => total + Math.max(...tier.map((signal) => weights[signal])),
    independent,
  );
}

/**
 * The most a single signal may be worth, and the bound every other number
 * below is derived from (#98).
 *
 * The scale is arbitrary — `DEFAULT_DUPLICATE_WEIGHTS` says so, and the
 * *ratios* are what carry the meaning — so there is no natural ceiling the
 * domain supplies, the way §40's oldest recordable resident bounds an age. A
 * bound is still needed, because the write half is administrator input
 * (CODING_STANDARDS 2.4), and this is the one that costs nothing real: the
 * defaults' heaviest signal is 45 and their whole scale is 112, so a weight in
 * the thousands is a typo or a paste, not a policy. A municipality that wants
 * finer ratios has three digits to express them in.
 */
export const MAX_DUPLICATE_WEIGHT = 1_000;

/**
 * One of §42's weights as a settings row may legitimately hold it — **the one
 * declaration of what a valid weight is, read and write** (#98).
 *
 * Parsed rather than cast, for the reason `classificationThresholdValue`
 * gives: `system_settings.value` is `jsonb` and this value is
 * administrator-supplied, so a string, a boolean or a negative number is a row
 * the read path has to survive rather than a shape it may assume.
 *
 * `int()`, because `DEFAULT_DUPLICATE_WEIGHTS` argues whole numbers as a
 * property of the scoring rather than as a convenience: a score is the sum of
 * the weights that fired, integers sum exactly, and §44's queue orders two
 * candidates without a floating-point tie that depends on the order the
 * signals were added in. A municipality tuning the weights inherits that
 * property instead of being the first caller to lose it.
 *
 * Negative weights are refused for a related reason: a signal that *subtracted*
 * would let an agreeing field lower a score, and detection's retrieval step
 * narrows by name similarity alone — so the pairs such a weight would rescue
 * are pairs the query never fetched. It would be a rule with no rows to apply
 * it to, which is `nameSimilarityFloor`'s argument in the other direction.
 */
export const duplicateWeightValue = z.number().int().min(0).max(MAX_DUPLICATE_WEIGHT);

/**
 * The cutoff as a settings row may hold it, bounded by what any configuration
 * could possibly score (#98).
 *
 * The upper bound is `maximumDuplicateScore` with every weight at its own
 * ceiling — derived rather than chosen, so the two numbers cannot disagree
 * about what a score can be. It is deliberately *not* the bound that matters — a threshold above the weights
 * actually configured is already unreachable, and that is a property of the
 * whole set rather than of this value, so it is `unreachableDuplicateThreshold`
 * and not this schema (ADR-0021's shape, one table over).
 */
export const MAX_DUPLICATE_THRESHOLD = maximumDuplicateScore(
  Object.fromEntries(
    DUPLICATE_SIGNALS.map((signal) => [signal, MAX_DUPLICATE_WEIGHT]),
  ) as Record<DuplicateSignal, number>,
);

export const duplicateThresholdValue = z.number().int().min(0).max(MAX_DUPLICATE_THRESHOLD);

/**
 * The name floor as a settings row may hold it: a `pg_trgm` similarity, and
 * one the retrieval query would actually have fetched (#98).
 *
 * `pg_trgm`'s `similarity()` produces a value in `[0, 1]` and nothing outside
 * it is a similarity at all, which is the upper bound. The lower bound is
 * tighter than that range and is the load-bearing one:
 * `RESIDENT_NAME_SIMILARITY_THRESHOLD` is the floor the *query* narrows by, so
 * a municipality that lowered this below it would be configuring the scorer to
 * accept names the query never returned — a rule with no rows to apply it to,
 * and detection quietly weaker than its configuration claims. `DuplicateScoringConfiguration`
 * states the relationship; this is where it is enforced on the way in.
 *
 * Not `int()`, unlike the two above: a similarity is a ratio of trigram sets
 * and 0.3 is the only kind of value it takes.
 */
export const nameSimilarityFloorValue = z
  .number()
  .min(RESIDENT_NAME_SIMILARITY_THRESHOLD)
  .max(1);

/**
 * §42's numbers as an administrator submits them — the whole set, always
 * (#98).
 *
 * Every weight, the cutoff and the floor together, and a request naming one of
 * them is refused. That is ADR-0021's argument applied to a larger set: the
 * one rule this write adds is that the cutoff must be reachable, which is a
 * property of the threshold *and* the eleven weights, and a patch naming one
 * of them would be judged against whatever the others happen to be in the
 * database — a refusal whose cause the caller cannot see, on a stored set that
 * is not guaranteed coherent to begin with (the read path falls through a
 * malformed row rather than failing, so it never is).
 *
 * `z.record` over `DUPLICATE_SIGNALS` rather than an object literal of eleven
 * keys: it is exhaustive — a missing signal is refused — and closed, so a
 * signal that is not §42's is `unrecognized_keys` rather than a weight nothing
 * will ever read.
 */
export const duplicateScoringInput = z.object({
  weights: z.record(z.enum(DUPLICATE_SIGNALS), duplicateWeightValue),
  threshold: duplicateThresholdValue,
  nameSimilarityFloor: nameSimilarityFloorValue,
});

export type DuplicateScoringInput = z.infer<typeof duplicateScoringInput>;

/**
 * The message an unreachable cutoff is refused with, and the field it is
 * reported against (#98).
 *
 * Named rather than inlined for the reason `OVERLAPPING_THRESHOLDS_MESSAGE` is:
 * the same string has to be the issue an editor shows against an input, the
 * `fieldErrors` entry a non-browser caller is answered with (ADR-0015), and
 * what a test asserts. It says what the consequence is rather than restating
 * the arithmetic, because "threshold <= sum(weights)" is true and unhelpful to
 * somebody who has just typed a number.
 */
export const UNREACHABLE_THRESHOLD_MESSAGE =
  "No pair could reach this score: it is above the total of every signal's weight, so nothing would ever be warned about.";

/** The input it is reported against, so the message lands on one field. */
export const UNREACHABLE_THRESHOLD_FIELD = "threshold";

/**
 * The one rule #98 adds: the refusal an unreachable cutoff earns, or `null`
 * when the set is coherent.
 *
 * A property of twelve numbers rather than of any one of them — a cutoff of
 * 200 is meaningless beside these weights and ordinary beside weights ten
 * times larger — and §41 calls duplicate prevention a core feature, so a
 * configuration under which no candidate can ever be raised is detection
 * switched off by a number nobody could read as switching it off. A
 * municipality that wants no warnings has `duplicate_detection` for that, and
 * a flag is the thing a surface can show as absent (§33).
 *
 * Returned as the `fieldErrors` shape rather than as a boolean, in the shape
 * `overlappingThresholds` returns for the same reason: the schema's two
 * consumers — the route and the editor — must attach the same message to the
 * same field.
 */
export function unreachableDuplicateThreshold(
  input: DuplicateScoringInput,
): Record<string, string> | null {
  return input.threshold <= maximumDuplicateScore(input.weights)
    ? null
    : { [UNREACHABLE_THRESHOLD_FIELD]: UNREACHABLE_THRESHOLD_MESSAGE };
}
