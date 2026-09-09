import {
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/**
 * The environment a flag row applies to (§28, §30). The values come from
 * `@/lib/feature-flags/environment`, which `serverEnv()` also reads, so the
 * column and the `FEATURE_FLAG_ENVIRONMENT` a deployment declares cannot
 * disagree.
 */
export const featureFlagEnvironment = pgEnum(
  "feature_flag_environment",
  FEATURE_FLAG_ENVIRONMENTS,
);

/**
 * Where a feature flag's configuration lives (PRD §28).
 *
 * Two kinds of row share the table, which is what §29's inheritance needs. A
 * `municipality_id` of null is the platform-wide default for the key — it
 * belongs to no tenant and is the row a municipality with no opinion falls
 * back to. A row carrying a `municipality_id` is that tenant's override for
 * the same key and environment. Nothing here layers them; the repository reads
 * both and the evaluation ticket decides which wins.
 *
 * `key` is deliberately `text` and not the registry's enum: the registry is
 * the closed set of flags the *code* knows (`FeatureFlagKey`), and a key
 * retired from it must still be readable as a row to be cleaned up rather than
 * making the table unqueryable. The type is enforced where the key is used;
 * the column only stores it.
 */
export const featureFlags = pgTable(
  "feature_flags",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    key: text("key").notNull(),
    /**
     * Null for the platform-wide default (§29). Cascades, because a flag
     * override is configuration belonging to the tenant and has no meaning
     * once the tenant is gone — unlike an audit row, which outlives it (§46).
     */
    municipalityId: uuid("municipality_id").references(() => municipalities.id, {
      onDelete: "cascade",
    }),
    environment: featureFlagEnvironment("environment").notNull(),
    /**
     * Off by default, so a row inserted without an opinion cannot activate a
     * capability (§35, CODING_STANDARDS 5.2).
     */
    enabled: boolean("enabled").notNull().default(false),
    /**
     * Feature-specific configuration, as §28 sketches it —
     * `{ "maxImportRows": 5000 }`. Null means the feature's own defaults; an
     * empty object would claim a configuration decision nobody made.
     */
    config: jsonb("config"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    /**
     * §28's constraint, and `NULLS NOT DISTINCT` because without it the
     * constraint would not cover the rows that matter most. Postgres treats
     * nulls as distinct by default, so a null `municipality_id` — every global
     * default — would be allowed twice for the same key and environment, and
     * the platform-wide default a tenant inherits would be whichever of two
     * rows the query happened to return first. The ambiguity §28 asks the
     * database to refuse is exactly that one.
     */
    unique("feature_flags_municipality_id_environment_key_unique")
      .on(table.municipalityId, table.environment, table.key)
      .nullsNotDistinct(),
    /**
     * §83's index on `key`: "everywhere this key is configured", which §36's
     * rollout status asks for. It is the one index the constraint above does
     * not already provide — `key` is that index's third column, so no prefix
     * of it answers a query by key alone.
     *
     * §83 also lists `municipality_id` and the `(municipality_id,
     * environment, key)` composite. Both are the unique index: it *is* that
     * composite, and `municipality_id` is its leading column, so a
     * hand-declared copy of either would be a second identical B-tree that
     * every write has to maintain.
     */
    index("feature_flags_key_idx").on(table.key),
  ],
);

export type FeatureFlag = typeof featureFlags.$inferSelect;
export type NewFeatureFlag = typeof featureFlags.$inferInsert;
