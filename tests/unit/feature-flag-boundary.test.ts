import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * CODING_STANDARDS 5.1, pinned the way `tests/unit/clerk-sdk-boundary.test.ts`
 * pins §16.1: a feature check goes through the OpenFeature client, and never
 * through `feature_flags`.
 *
 * This is not tidiness. §24 says in as many words that the point of OpenFeature
 * is to be able to move the storage to LaunchDarkly, Flagsmith or Unleash
 * without rewriting feature-flag usage across the application. That property
 * exists only while the number of places reading the table stays at one — and
 * a table is one convenient import away from any file that wants it, which no
 * type can prevent. So the list is here, and adding to it is a reviewable diff
 * that has to say why (CODING_STANDARDS 8.5).
 *
 * Three boundaries, each a different way to get behind the abstraction: the
 * repository, the table itself, and the SDK the accessor wraps.
 */

const SOURCE_ROOT = join(process.cwd(), "src");

/**
 * The files allowed to *call* the flag repository, and why each one is.
 *
 * Calling it, not naming its types: `FeatureFlagRecord` is the shape of a row,
 * and the provider and §29's resolution work on rows. A type import compiles
 * to nothing and reads no table, so it is the query that is pinned — and the
 * second assertion below keeps even the type inside the module.
 */
const REPOSITORY_CALLERS = [
  // The provider's source: the one line in the application that joins
  // OpenFeature to the database, and where §34's cache sits.
  "src/modules/feature-flags/source.ts",
  // §36's administration (#51). Added deliberately, and it does not weaken
  // what this file protects: CODING_STANDARDS 5.1 is about *reading* a flag —
  // "is this capability available here" goes through the OpenFeature client so
  // the storage can move to LaunchDarkly (§24) — and changing the
  // configuration is the operation no evaluation abstraction can stand in for.
  // A hosted provider would replace this file too, but it would replace it
  // with that provider's admin API rather than with an evaluation.
  //
  // Two things keep it from being a way in. Every function it exports takes a
  // `PlatformContext`, so only a caller past §21.4 can reach one; and it
  // returns rollout status rather than an answer, which is a different
  // question from the one a call site asks.
  "src/modules/feature-flags/administration.ts",
  // §36's delegated half (#52): the read a municipal administrator makes of
  // their own municipality's delegable flags, and the write that adopts one.
  //
  // On this list for the same reason as the file above, and it is the same
  // operation: changing the configuration, and reporting what is configured.
  // The read cannot go through the OpenFeature client either — it has to say
  // whether the municipality carries a row of its own or inherits the
  // platform's default, which an evaluation deliberately does not answer.
  //
  // What keeps it from being a way in is narrower than §21.4 but no weaker:
  // every function takes a `TenantRequestContext`, so the municipality is the
  // hostname-resolved one (CODING_STANDARDS 1.1); the read's query carries
  // that tenant's predicate; and the write's row key is built from the same
  // context, so there is no parameter that could name another tenant's row.
  "src/modules/feature-flags/delegation.ts",
];

/**
 * The files allowed to name the `feature_flags` table.
 *
 * Reaching for the table directly is the same breach as reaching for the
 * repository, one layer lower down: it skips §29's layering as well as the
 * provider, so a call site would see a row rather than an answer.
 */
const TABLE_USERS = [
  // The schema itself. `src/db/schema/index.ts` re-exports the module rather
  // than naming the table, so it is not on this list.
  "src/db/schema/feature-flags.ts",
  // The seed writes §29's platform-wide default for every declared key, which
  // predates there being anything to evaluate.
  "src/db/seed.ts",
  // The repository, which owns the query and its tenant predicate (#48), and
  // §36's writes to the same table (#51). Both sides live in the one file so
  // this list does not grow a second entry every time the table is touched.
  "src/modules/feature-flags/repository.ts",
  // §46's subject resolution (#106), and it reads one column: the `key` a
  // `feature_flag.*` entry's `entity_id` names, so the trail can say which
  // flag was changed instead of printing a uuid. It evaluates nothing and asks
  // nothing about a flag's state — §29's layering is about *answers*, and a
  // name is not one.
  "src/modules/audit/subjects.ts",
  // The same column, on the other side of §29's layering (#108): the platform
  // trail's subject resolution names the *default* row a `feature_flag.*` entry
  // with no municipality points at, and spells `isNull(municipality_id)` to do
  // it — the mirror image of the tenant lookup above, which resolves an
  // override. It evaluates nothing either.
  "src/modules/audit/platform-subjects.ts",
];

/**
 * The files allowed to import the OpenFeature SDK.
 *
 * The accessor is the application's flag API (§68). A route or a page holding
 * a `Client` of its own could evaluate with a default of its choosing, which
 * is how §35's failsafe stops being a property of the platform and becomes a
 * habit at each call site.
 */
const SDK_IMPORTERS = [
  // §30's evaluation context, which is typed against the SDK's own.
  "src/lib/feature-flags/evaluation-context.ts",
  // The provider itself.
  "src/modules/feature-flags/provider.ts",
  // The registration and the accessor.
  "src/modules/feature-flags/accessor.ts",
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const files = sourceFiles(SOURCE_ROOT).map((file) => ({
  path: relative(process.cwd(), file),
  source: readFileSync(file, "utf8"),
}));

function matching(pattern: RegExp): string[] {
  return files
    .filter(({ source }) => pattern.test(source))
    .map(({ path }) => path)
    .sort();
}

/** Inside the module the repository is a relative sibling; outside, the alias. */
const MODULE_ROOT = "src/modules/feature-flags/";

function importsRepository(file: { path: string; source: string }, valueOnly: boolean): boolean {
  const specifier = file.path.startsWith(MODULE_ROOT)
    ? String.raw`(?:@/modules/feature-flags/repository|\./repository)`
    : String.raw`@/modules/feature-flags/repository`;
  // `import type` reads nothing and compiles to nothing, so a value import is
  // what "queries the table" means; the second assertion covers the type too.
  const clause = valueOnly ? String.raw`^import\s+(?!type\b)[^;]*?from ` : "from ";

  return new RegExp(`${clause}"${specifier}"`, "m").test(file.source);
}

describe("the flag repository", () => {
  it("finds the files to check, so an empty glob cannot pass this file", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("is queried only by the provider's source", () => {
    const callers = files
      .filter((file) => importsRepository(file, true))
      .map((file) => file.path)
      .sort();

    expect(callers).toEqual([...REPOSITORY_CALLERS].sort());
  });

  it("is not named at all outside the feature-flags module", () => {
    const outsiders = files
      .filter((file) => !file.path.startsWith(MODULE_ROOT) && importsRepository(file, false))
      .map((file) => file.path);

    expect(outsiders).toEqual([]);
  });
});

describe("the feature_flags table", () => {
  it("is named only where it is defined, seeded and queried", () => {
    // The Drizzle table object, however it is imported: from the barrel, from
    // its own module, or as a relative sibling inside `src/db`.
    expect(matching(/\bfeatureFlags\b/)).toEqual([...TABLE_USERS].sort());
  });
});

describe("the OpenFeature SDK", () => {
  it("is imported only by the provider, the accessor and §30's context", () => {
    expect(matching(/from "@openfeature\/[a-z-]+"/)).toEqual([...SDK_IMPORTERS].sort());
  });
});
