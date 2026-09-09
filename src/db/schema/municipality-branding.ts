import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/**
 * The tenant's white-label appearance (PRD §17, §19). Phase 3 reads these
 * values and emits them as design tokens during server rendering (§64.1);
 * this ticket only stores them.
 *
 * Every column is nullable and there is no default palette here: an absent
 * value means "use the platform theme" (§64.1), and the platform theme lives
 * in the stylesheet, not in a row that would then need migrating whenever it
 * changes. The colours are administrator-supplied text and are validated as
 * colours at the boundary, not by this table (CODING_STANDARDS 2.3).
 */
export const municipalityBranding = pgTable("municipality_branding", {
  id: uuid("id").primaryKey().$defaultFn(uuidV7),
  // Unique, not merely indexed: one tenant has one appearance, so a second row
  // would make the palette ambiguous. This doubles as §83's index.
  municipalityId: uuid("municipality_id")
    .notNull()
    .unique()
    .references(() => municipalities.id, { onDelete: "cascade" }),

  appName: text("app_name"),
  logoUrl: text("logo_url"),
  faviconUrl: text("favicon_url"),

  primaryColor: text("primary_color"),
  secondaryColor: text("secondary_color"),
  accentColor: text("accent_color"),

  headerText: text("header_text"),
  footerText: text("footer_text"),

  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type MunicipalityBranding = typeof municipalityBranding.$inferSelect;
export type NewMunicipalityBranding = typeof municipalityBranding.$inferInsert;
