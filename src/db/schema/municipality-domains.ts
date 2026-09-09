import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/** PRD §12's domain types, and the two tenant-bearing cases of `resolveHostname`. */
export const domainType = pgEnum("domain_type", ["PLATFORM_SUBDOMAIN", "CUSTOM_DOMAIN"]);

/**
 * The hostname-to-tenant map every request is resolved through (PRD §12, §13).
 *
 * `hostname` is unique across the whole table, not per municipality (§60): the
 * hostname is the only thing tenant resolution has to go on, so two
 * municipalities claiming one hostname would make the tenant ambiguous.
 * Hostnames are stored normalized — lowercased and portless, as
 * `normalizeHostname` returns them — because the lookup compares on equality.
 */
export const municipalityDomains = pgTable(
  "municipality_domains",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    municipalityId: uuid("municipality_id")
      .notNull()
      // A domain has no meaning without its tenant, so it goes with it. Audit
      // rows do not (see `audit_logs`).
      .references(() => municipalities.id, { onDelete: "cascade" }),
    hostname: text("hostname").notNull().unique(),
    domainType: domainType("domain_type").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    /** A custom domain is unverified until its DNS is proven (§8.3). */
    isVerified: boolean("is_verified").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // §83: the tenant's own domains are listed and revoked together.
    index("municipality_domains_municipality_id_idx").on(table.municipalityId),
    // One primary hostname per tenant, for the same reason `hostname` is
    // unique: two would make "the tenant's canonical URL" ambiguous. Partial,
    // because the non-primary domains are unconstrained.
    uniqueIndex("municipality_domains_one_primary_idx")
      .on(table.municipalityId)
      .where(sql`${table.isPrimary}`),
  ],
);

export type MunicipalityDomain = typeof municipalityDomains.$inferSelect;
export type NewMunicipalityDomain = typeof municipalityDomains.$inferInsert;
export type DomainType = (typeof domainType.enumValues)[number];
