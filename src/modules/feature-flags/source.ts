import { db } from "@/db/client";

import type { FeatureFlagSource } from "./provider";
import { listApplicableFeatureFlags } from "./repository";

/**
 * The provider's production source: §28's table, through the repository that
 * owns its predicate.
 *
 * One line, in its own file, because it is the only line in the application
 * that joins the OpenFeature provider to the database. Everything above it —
 * the accessor, the provider, §29's resolution — works on rows and can be
 * tested without one, and everything below it is #48's repository. #50's cache
 * wraps this function and nothing else has to know.
 *
 * The pooled `db`, not `transactionalDb()`: evaluation is a single-statement
 * read, so it wants the pooler and has no transaction to open
 * (CODING_STANDARDS 4.3, 4.4).
 */
export const databaseFeatureFlags: FeatureFlagSource = (context, environment) =>
  listApplicableFeatureFlags(context, db, environment);
