/**
 * `pg_trgm`'s similarity, in TypeScript (ADR-0007, PRD §42; #92).
 *
 * **Why this exists at all.** §42's scoring module is pure and free of the
 * database, because CODING_STANDARDS 8.1 requires it: the rule that decides
 * whether two people are the same person has to be testable without a
 * transaction. The name comparison is the heaviest signal in that rule, so it
 * has to be computable here — and the one comparison the rest of the registry
 * already uses is `pg_trgm`'s.
 *
 * **The database and this file do different jobs.** The query narrows: `%`
 * over `residents_normalized_name_trgm_idx` finds the handful of rows worth
 * looking at, which is index work and cannot be done here. This file scores:
 * it turns each of those rows into a contribution, which is application work
 * and must not be done there. So the two are not a duplicated rule — they are
 * a recall step and a precision step, and the only thing they have to agree on
 * is that everything the scorer would accept, the query returns. That is
 * `nameSimilarityFloor` never dropping below the query's floor
 * (`./configuration.ts`), and `tests/integration/duplicate-detection.test.ts`
 * additionally compares this function's answers against PostgreSQL's own
 * `similarity()` on real pairs rather than trusting the reimplementation.
 *
 * **The algorithm**, which is `pg_trgm`'s and not an approximation of it: each
 * word is padded with two leading spaces and one trailing space, every
 * three-character window of the padding is a trigram, and the similarity of
 * two strings is the size of the intersection of their trigram sets over the
 * size of the union. The inputs here have already been through
 * `normalizeResidentName` (ADR-0007), so they are lowercase, alphanumeric and
 * single-spaced — which is why there is no case folding and no punctuation
 * handling below. Feeding it anything else is a caller error, not a case.
 */

/** The padding `pg_trgm` puts around a word before cutting it into threes. */
const LEADING_PAD = "  ";
const TRAILING_PAD = " ";
const TRIGRAM_LENGTH = 3;

/**
 * The distinct trigrams of a normalized name.
 *
 * A set, because `pg_trgm` compares sets: a name whose trigram repeats — "ana
 * nana" — contributes that trigram once, and counting it twice would make a
 * string more similar to itself than to anything, which it already is.
 */
export function trigrams(normalized: string): ReadonlySet<string> {
  const found = new Set<string>();

  for (const word of normalized.split(" ")) {
    if (word.length === 0) {
      continue;
    }

    const padded = `${LEADING_PAD}${word}${TRAILING_PAD}`;

    for (let start = 0; start + TRIGRAM_LENGTH <= padded.length; start += 1) {
      found.add(padded.slice(start, start + TRIGRAM_LENGTH));
    }
  }

  return found;
}

/**
 * How alike two normalized names are, between 0 and 1.
 *
 * Two empty strings are 0 and not 1, which is the answer `pg_trgm` gives and
 * also the one detection needs: a resident always has a first and a last name
 * (`residents.normalized_name` is `notNull`), so an empty side here means a
 * caller passed something that is not a name, and reporting that as a perfect
 * match would make every such record a duplicate of every other.
 */
export function nameSimilarity(left: string, right: string): number {
  const a = trigrams(left);
  const b = trigrams(right);

  if (a.size === 0 || b.size === 0) {
    return 0;
  }

  let shared = 0;

  for (const trigram of a) {
    if (b.has(trigram)) {
      shared += 1;
    }
  }

  // |A ∪ B| = |A| + |B| − |A ∩ B|, so the union never has to be built.
  return shared / (a.size + b.size - shared);
}
