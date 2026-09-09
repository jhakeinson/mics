import { index, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

/**
 * `PROVISIONING` exists because a municipality is created in two systems and
 * neither record is usable alone (ADR-0005): the row lands here, the Clerk
 * organization is created, and only then does the row become `ACTIVE` carrying
 * its `clerk_org_id`. A `PROVISIONING` municipality resolves to no tenant, so a
 * half-finished creation is a visible, retryable row rather than an orphan.
 *
 * `ARCHIVED` is the end state `municipality.archive` (§21.4) moves a row to;
 * tenant data is archived, never hard-deleted (CODING_STANDARDS 4.5). There is
 * deliberately no fourth state: nothing in the MVP suspends a tenant, and an
 * unreachable enum member invites code that branches on it.
 */
export const municipalityStatus = pgEnum("municipality_status", [
  "PROVISIONING",
  "ACTIVE",
  "ARCHIVED",
]);

/**
 * The tenant (PRD §19, §57). One row per Philippine municipality or city.
 *
 * Identity is independent of branding, name and domain (§57), which is why the
 * name lives here but the hostname lives in `municipality_domains` and the
 * palette in `municipality_branding`.
 */
export const municipalities = pgTable(
  "municipalities",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    name: text("name").notNull(),
    province: text("province").notNull(),
    region: text("region").notNull(),
    /**
     * Philippine Standard Geographic Code — the national identifier for the
     * unit, so it is unique platform-wide. Nullable because a municipality can
     * be provisioned before its code is confirmed.
     */
    psgcCode: text("psgc_code").unique(),
    /**
     * The Clerk Organization backing this tenant (§16). Null while
     * `PROVISIONING`, and unique once set: one organization is one
     * municipality, never a hierarchy of them (§16, §91).
     */
    clerkOrgId: text("clerk_org_id").unique(),
    status: municipalityStatus("status").notNull().default("PROVISIONING"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index("municipalities_status_idx").on(table.status)],
);

export type Municipality = typeof municipalities.$inferSelect;
export type NewMunicipality = typeof municipalities.$inferInsert;
export type MunicipalityStatus = (typeof municipalityStatus.enumValues)[number];
