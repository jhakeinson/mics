import { index, pgEnum, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { barangays } from "./barangays";
import { municipalities } from "./municipalities";

/**
 * §56.2's two states, and the one CODING_STANDARDS 1.8 makes the immediate
 * authority on access: session claims lag a role change until the token
 * refreshes (§16.5), so a deactivation is checked against this column rather
 * than against the token.
 *
 * Two and no third: nothing in the MVP suspends a user, and an unreachable
 * enum member invites code that branches on it.
 */
export const userStatus = pgEnum("user_status", ["ACTIVE", "INACTIVE"]);

/**
 * The mirrored application user (PRD §16.2) — what Clerk cannot answer.
 *
 * A **read model**, and never the authority for a permission decision: those
 * come from the session claims read through the SDK (§16.1). It exists for the
 * four questions Clerk's API cannot answer at this scale — the filterable user
 * list (§56), the barangay scope Clerk has no field for (§22.1), the actor's
 * role *at the time of an action* (§46), and the join against residents Phase 6
 * needs.
 *
 * Every column below is either Clerk's own assertion about a membership or one
 * of the two things that are MICS's: `barangay_id` (§22.1) and `status`
 * (§56.2). That split is what decides who may write what. Clerk's columns are
 * written by the membership webhook (§16.3, ADR-0005) and by the reconciliation
 * that repairs a period of its loss (#62); MICS's two are §56's management
 * surface's, which also mirrors the role it has just asked Clerk to change
 * (#61, ADR-0016).
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    municipalityId: uuid("municipality_id")
      .notNull()
      // With its tenant, like the tenant's barangays, domains and branding: a
      // membership of a municipality that no longer exists is not a user of
      // anything. Resolved from the event's organization id through
      // `municipalities.clerk_org_id` and never from anything a request
      // supplies (§14, CODING_STANDARDS 1.1).
      .references(() => municipalities.id, { onDelete: "cascade" }),
    /**
     * The scope Clerk has no field for (§22.1), and the reason this table
     * exists at all.
     *
     * Nullable because §56.1 makes it so: a newly accepted member has a role
     * and no barangay, and until one is assigned a barangay-scoped role
     * resolves to *no* access rather than to all of it
     * (CODING_STANDARDS 1.4, `resolveScope`).
     *
     * `set null` rather than `cascade`: a barangay that is deleted must not
     * take the municipality's staff with it. Deactivation is what actually
     * happens to a barangay (§55), and it leaves this column alone.
     */
    barangayId: uuid("barangay_id").references(() => barangays.id, {
      onDelete: "set null",
    }),
    clerkUserId: text("clerk_user_id").notNull(),
    clerkOrgId: text("clerk_org_id").notNull(),
    /**
     * The role Clerk asserted, mirrored for listing (§56) and for audit (§46).
     *
     * `text` and not an enum over §21.2's four roles, deliberately. The role
     * set is Clerk's and instance-wide (§16.4), so a role added there before it
     * is added here would make the webhook fail to mirror a membership that
     * genuinely exists — and this table is a read model, not a gate: a role it
     * has never heard of already resolves to no access (`resolveScope`), which
     * is the safe reading rather than a refused webhook.
     */
    role: text("role").notNull(),
    status: userStatus("status").notNull().default("ACTIVE"),
    /**
     * When Clerk last changed the membership this row mirrors — the event's own
     * `updated_at`, not ours.
     *
     * This is the ordering guard ADR-0005 requires. Webhook delivery is
     * unordered, so a stale `organizationMembership.updated` can arrive after a
     * newer one; an event whose `updated_at` is older than this column is
     * ignored rather than applied, which is what stops the older role
     * overwriting the newer. The replay half of the same problem is the
     * `processed_webhook_events` ledger — a redelivery of the *same* message —
     * and the two are different hazards needing different answers.
     */
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    /**
     * One membership is one row, and the constraint that makes the webhook
     * safe to replay.
     *
     * On the Clerk pair rather than on `(municipality_id, clerk_user_id)`: the
     * membership is what the event is about, and the organization is what the
     * municipality was resolved *from*, so keying the constraint on Clerk's own
     * identifiers means a second row for the same membership is impossible even
     * if the organization were ever remapped. Named, so the mirror's upsert
     * targets it explicitly.
     */
    unique("users_clerk_org_id_clerk_user_id_key").on(table.clerkOrgId, table.clerkUserId),
    /**
     * §83's two composites over this table, and deliberately none of its
     * standalone entries.
     *
     * `municipality_id` alone is the leading column of both composites, so the
     * tenant predicate every query carries is already served. `barangay_id` and
     * `status` alone would serve a query with no tenant predicate, and there is
     * no such query: a barangay-scoped read filters by *both*
     * (CODING_STANDARDS 1.2, 1.4), which is the composite. `created_at` and
     * `updated_at` are §83's resident-table entries — nothing sorts or ranges
     * this table by either, and §82's scale here is a municipality's staff
     * rather than its population.
     *
     * `(municipality_id, barangay_id)` is §61's scoped read — the barangay's own
     * staff — and `(municipality_id, status)` is §56's list, which filters by
     * exactly that.
     */
    index("users_municipality_id_barangay_id_idx").on(table.municipalityId, table.barangayId),
    index("users_municipality_id_status_idx").on(table.municipalityId, table.status),
    /**
     * The key the *actor* is looked up by, which has no tenant in hand yet:
     * §16.5's status check runs on every request from a `clerkUserId` off the
     * session, and §20.1 lets one person hold memberships in several
     * municipalities, so this is not unique.
     */
    index("users_clerk_user_id_idx").on(table.clerkUserId),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type UserStatus = (typeof userStatus.enumValues)[number];
