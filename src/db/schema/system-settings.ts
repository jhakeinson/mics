import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

/**
 * Platform-wide configuration (PRD §58). Rows are addressed by a dotted `key`
 * so a setting can be added without a migration, and `value` is `jsonb` because
 * §40's classification thresholds are numbers while other settings are not.
 *
 * Phase 6 layers per-municipality overrides on top of these defaults; the row
 * here is the platform fallback, not a tenant-owned record, which is why there
 * is no `municipality_id`.
 */
export const systemSettings = pgTable("system_settings", {
  id: uuid("id").primaryKey().$defaultFn(uuidV7),
  key: text("key").notNull().unique(),
  value: jsonb("value").notNull(),
  description: text("description"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SystemSetting = typeof systemSettings.$inferSelect;
export type NewSystemSetting = typeof systemSettings.$inferInsert;
