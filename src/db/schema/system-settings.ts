import { jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/**
 * Configuration the platform and its tenants read (PRD §40, §58). Rows are
 * addressed by a dotted `key` so a setting can be added without a migration,
 * and `value` is `jsonb` because §40's classification thresholds are numbers
 * while other settings are not.
 *
 * Two kinds of row share the table, exactly as `feature_flags` does for §29's
 * inheritance. A `municipality_id` of null is the **platform default** for the
 * key — it belongs to no tenant and is what a municipality with no opinion
 * falls back to. A row carrying a `municipality_id` is that tenant's own
 * value for the same key. Nothing here layers them: the repository reads both
 * and the module that owns the key decides which wins
 * (`src/modules/residents/thresholds.ts` for §40's two).
 *
 * The scope arrived in #75 and it is what makes §40's thresholds a
 * municipality's own. Before it, one row per key meant one answer for the
 * whole platform, so "these thresholds should be configurable" could only ever
 * have meant configurable by us. ADR-0020 is why that scope also settles that
 * nothing derived from a threshold may be stored.
 */
export const systemSettings = pgTable(
  "system_settings",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    /**
     * Null for the platform default (§29's shape, applied to settings).
     *
     * Cascades: a tenant's setting is configuration belonging to that tenant
     * and has no meaning once the tenant is gone — unlike an audit row, which
     * outlives it (§46). What survives the cascade is the platform default,
     * because it never had a `municipality_id` to cascade from.
     */
    municipalityId: uuid("municipality_id").references(() => municipalities.id, {
      onDelete: "cascade",
    }),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // `$onUpdate` rather than a trigger: every write goes through Drizzle, and a
    // stale `updated_at` on a setting an administrator has edited is misleading.
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    /**
     * One value per key per scope — and `NULLS NOT DISTINCT` for the reason
     * `feature_flags` needs it, which is the case that matters most here too.
     * Postgres treats nulls as distinct by default, so every *platform
     * default* — the rows with a null `municipality_id` — could be inserted
     * twice for one key, and the fallback a tenant inherits would be whichever
     * of two rows the query happened to return first. A re-run of `pnpm
     * db:seed` is precisely the thing that would do it.
     *
     * This replaces #75's predecessor, a table-wide unique on `key` alone.
     * That constraint is what a municipality scope is incompatible with: it
     * refused San Roque's `resident.minor_max_age` the moment the platform
     * had one.
     *
     * `municipality_id` leads, like every other tenant-owned index in this
     * schema, so the constraint's own B-tree answers "this tenant's settings"
     * as well as the exact key lookup. There is deliberately no second index
     * on `key`: unlike §36's flag rollout, no surface here asks "where is this
     * key configured across every tenant", and a handful of rows per
     * municipality is not a table that needs one speculatively.
     */
    unique("system_settings_municipality_id_key_unique")
      .on(table.municipalityId, table.key)
      .nullsNotDistinct(),
  ],
);

export type SystemSetting = typeof systemSettings.$inferSelect;
export type NewSystemSetting = typeof systemSettings.$inferInsert;
