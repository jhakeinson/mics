import {
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/**
 * `INACTIVE` is what a merged or renamed unit becomes: it stops accepting new
 * records, and every record already attributed to it stays exactly where it is
 * (PRD §47, CODING_STANDARDS 4.5). Reversible on purpose — a barangay
 * deactivated by mistake, or one reinstated after a boundary change, moves
 * back — which is the difference between this and `municipalities.ARCHIVED`,
 * whose row is at the end of its editable life.
 *
 * Two states and no third: nothing in the MVP suspends a barangay or provisions
 * one in a second system, and an unreachable enum member invites code that
 * branches on it.
 */
export const barangayStatus = pgEnum("barangay_status", ["ACTIVE", "INACTIVE"]);

/**
 * The municipality's interior, and the unit of scope inside a tenant
 * (PRD §55, CONTEXT.md).
 *
 * Every row belongs to exactly one municipality, and that column is the tenant
 * predicate every read and write of this table is built through — `tenantOwned`
 * in `src/db/tenant-scope.ts` (§61, CODING_STANDARDS 1.2).
 */
export const barangays = pgTable(
  "barangays",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    municipalityId: uuid("municipality_id")
      .notNull()
      // With its tenant, like the tenant's domains and branding: a barangay
      // has no meaning outside the municipality it is part of. Audit rows do
      // not go with it — `audit_logs.barangay_id` carries no foreign key for
      // exactly that reason (§46).
      .references(() => municipalities.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * Philippine Standard Geographic Code for the barangay.
     *
     * Nullable, as the municipality's own is (§57): a row can exist without
     * one, which is what lets a later phase's import land units whose codes
     * have not been confirmed. The create contract asks for one, so every
     * barangay added through the API carries it.
     */
    psgcCode: text("psgc_code"),
    status: barangayStatus("status").notNull().default("ACTIVE"),
    /** §55's two contact columns, both free text: a barangay hall's address and
     * however it prefers to be reached. Neither is parsed by anything. */
    address: text("address"),
    contactInformation: text("contact_information"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // §83's index on `municipality_id`: the tenant predicate is on every query
    // against this table, and listing a municipality's barangays is the read
    // the management screen and every barangay selector make.
    index("barangays_municipality_id_idx").on(table.municipalityId),
    /**
     * §60's constraint, and the whole point of it: "Barangay 1" is a name
     * almost every municipality in the country uses, so a table-wide unique on
     * `name` would make the second tenant's setup impossible. The same name in
     * two municipalities coexists; a second one in the same municipality is
     * refused, and the repository reports that refusal as a field-level answer
     * rather than a 500 (§85).
     *
     * Named, because the repository tells this conflict apart from the one on
     * `psgc_code` below by the constraint the driver reports — they are two
     * different corrections for an administrator to make.
     */
    unique("barangays_municipality_id_name_key").on(
      table.municipalityId,
      table.name,
    ),
    /**
     * The code is unique within the municipality too, and deliberately not
     * beyond it.
     *
     * A PSGC code is a national identifier, so a platform-wide unique looks
     * like the right constraint — and it was, until it met
     * CODING_STANDARDS 7.2. Refusing municipality A's code because
     * municipality B already quoted it has to tell A *why*, and that answer
     * confirms a row exists in another tenant, which §15 forbids as plainly as
     * it forbids reading one. Refusing without saying why is no better: it
     * leaves an administrator with a form they cannot correct.
     *
     * So the constraint is scoped, which is what §60 asks of a unique
     * constraint by default — it names only hostnames and resident identifiers
     * as platform-wide. What it still catches is the mistake an administrator
     * can act on: the same code typed twice into their own roster. Two
     * municipalities colliding nationally is a data-quality question for a
     * phase that has somewhere to report it.
     *
     * Nulls are distinct in Postgres, so the units whose code is not confirmed
     * yet are unconstrained.
     */
    unique("barangays_municipality_id_psgc_code_key").on(
      table.municipalityId,
      table.psgcCode,
    ),
  ],
);

export type Barangay = typeof barangays.$inferSelect;
export type NewBarangay = typeof barangays.$inferInsert;
export type BarangayStatus = (typeof barangayStatus.enumValues)[number];
