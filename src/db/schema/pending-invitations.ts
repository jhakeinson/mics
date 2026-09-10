import {
  check,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { barangays } from "./barangays";
import { municipalities } from "./municipalities";
import { users } from "./users";

/**
 * Why a barangay chosen at invite time was not the barangay the member arrived
 * with (PRD §56.1, §47; #66).
 *
 * One member and no second, deliberately, and an enum rather than `text` for
 * that reason: the value reaches §56's screen as a *sentence* — "Barangay San
 * Roque was deactivated after the invitation was sent" — so a writer able to
 * invent a reason would be inventing one the screen has no words for. A second
 * reason is a migration and a second sentence, together.
 *
 * The reason a barangay can stop being assignable between the invitation and
 * its acceptance is §55's deactivation, which is the only thing that ordinarily
 * happens to a barangay: a *deleted* barangay takes this row's `barangay_id`
 * with it (`set null` below), so it arrives here as an invitation that named no
 * barangay — indistinguishable from one that never did, and the member is
 * unassigned either way, which is the same correct outcome (§56.1).
 */
export const pendingScopeDropReason = pgEnum("pending_scope_drop_reason", ["BARANGAY_INACTIVE"]);

/**
 * The scope a municipal administrator chose for somebody who does not exist yet
 * (PRD §56.1, ADR-0017; #66).
 *
 * The one table in the codebase that describes a person before MICS has a row
 * for them, and it is not a second source of truth about a user. MICS creates
 * no users: a colleague arrives by accepting a Clerk organization invitation,
 * and their `users` row appears when the membership webhook lands (§16.3,
 * ADR-0005). Between those two moments the barangay the administrator chose has
 * nowhere to live, and this is where it lives.
 *
 * Keyed by Clerk's invitation id, because that is the identity of the thing
 * being described. It is what §56's screen revokes by, what the audit row
 * records (§46), and what `organizationInvitation.revoked` names — so a
 * surrogate key would be a second identifier for one invitation and a lookup to
 * get back to Clerk's.
 *
 * The row is *spent* rather than authoritative. Once the membership arrives the
 * mirror holds the barangay and this row's only remaining job is to explain a
 * scope that was dropped (see `pendingScopeDropReason`); nothing reads it for a
 * user's current scope, which is `users.barangay_id` (§22.1).
 *
 * `resolved_at` is the whole of the lifecycle. Null is pending; set is spent,
 * whatever the outcome. A revoked invitation's row is deleted rather than
 * resolved — there is no member to explain anything to — and an *expired* one
 * needs no write at all, because every read below is bounded by `expires_at`.
 * See ADR-0017.
 *
 * A platform administrator inviting into a municipality they named writes the
 * same row (§21.4; #68). That is deliberate reuse rather than convenience: the
 * scope has the same lifecycle whoever chose it, and a second table would give
 * the webhook — still the mirror's only writer — two places to look. What
 * differs is who is recorded as having chosen it, which is
 * `invited_by_platform_actor` below.
 */
export const pendingInvitations = pgTable(
  "pending_invitations",
  {
    /** Clerk's `orginv_…`. Not a uuid, so ADR-0003 does not apply to it. */
    clerkInvitationId: text("clerk_invitation_id").primaryKey(),
    municipalityId: uuid("municipality_id")
      .notNull()
      // With its tenant, like the tenant's barangays: an invitation into a
      // municipality that no longer exists is an invitation to nothing. The
      // municipality is the hostname-resolved tenant of the request that issued
      // it and never a value a caller named (§14, CODING_STANDARDS 1.1).
      .references(() => municipalities.id, { onDelete: "cascade" }),
    /**
     * The address the invitation was sent to, normalized the way
     * `inviteUserInput` normalizes it (lowercased, trimmed).
     *
     * This is what the membership event is matched against, and the reason the
     * normalization is load-bearing rather than tidy: Clerk's membership payload
     * carries the member's own identifier, and two spellings of one mailbox
     * would make the match miss and leave a member unscoped for no reason
     * anybody could see.
     */
    emailAddress: text("email_address").notNull(),
    /**
     * The role the invitation was issued with — Clerk's, mirrored here for the
     * same reason `users.role` mirrors it: this table is read by an operator
     * asking what was asked for, and Clerk's copy is a round trip away.
     *
     * `text` and not an enum over §21.2's four roles, for `users.role`'s
     * reason: the role set is Clerk's and instance-wide (§16.4).
     */
    role: text("role").notNull(),
    /**
     * The barangay chosen at invite time (§56.1), or null when none was — which
     * stays legal and still means no access on arrival (CODING_STANDARDS 1.4).
     *
     * `set null` rather than `cascade`: a barangay that is deleted must not take
     * an outstanding invitation with it. What actually happens to a barangay is
     * §55's deactivation, and that leaves this column alone — the webhook
     * refuses to apply it instead, and says why.
     */
    barangayId: uuid("barangay_id").references(() => barangays.id, { onDelete: "set null" }),
    /**
     * The actor who issued it and the role they held at the time (§46).
     *
     * Here as well as on the audit row the invitation wrote, and not
     * redundantly: the audit row the *webhook* writes when it drops a scope has
     * no request and no session behind it, so the actor it names has to come
     * from somewhere. This is that somewhere.
     *
     * `set null` on the actor, because a departed administrator's row may be
     * removed with their municipality's staff while an invitation they sent is
     * still outstanding; `invited_by_role` is a snapshot and stays either way,
     * which is what §46 asks of a role held at the time.
     */
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    invitedByRole: text("invited_by_role"),
    /**
     * The platform administrator who issued it, when one did (§21.4, §46; #68).
     *
     * Clerk's own `user_…` and not a `users.id`, because there is no row to
     * reference: a platform actor resolves to no tenant and has no mirror row
     * (§20.2), and minting one to satisfy a foreign key would be inventing the
     * membership §16.2 says the webhook alone writes. So `invited_by` stays
     * null for a platform-initiated invitation and this column carries the
     * actor instead; `invited_by_role` is `super_admin`, the capacity §46 asks
     * for.
     *
     * Non-null is therefore the whole of "this invitation came from the
     * platform", which is what tells the two surfaces apart on a row the
     * webhook reads with no session behind it — including the audit row it
     * writes for a scope it had to drop.
     */
    invitedByPlatformActor: text("invited_by_platform_actor"),
    /**
     * Clerk's own expiry for the invitation.
     *
     * The whole of the expiry half of the lifecycle: a row past this instant is
     * matched by nothing, so an expired invitation cannot scope a membership
     * however long the row sits here. Deleting it is housekeeping rather than
     * correctness (ADR-0017).
     */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Null while the invitation is outstanding; set once it is spent. */
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /**
     * The Clerk user the membership turned out to belong to, recorded when the
     * row is resolved.
     *
     * The mirror is keyed by it, so it is what joins a dropped scope to the
     * member §56's screen is showing. Absent until the invitation is accepted,
     * because until then there is no user — which is this table's whole premise.
     */
    clerkUserId: text("clerk_user_id"),
    droppedReason: pendingScopeDropReason("dropped_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    /**
     * One outstanding invitation per address per municipality, which is what
     * makes the webhook's match unambiguous rather than a choice between rows.
     *
     * Partial, and it has to be: a spent row for an address is history, and a
     * colleague who left and is being invited back has one. The route refuses a
     * second *live* invitation before it reaches Clerk
     * (`hasPendingInvitation`), and this is the constraint that makes the
     * refusal a guarantee rather than a read-then-write — the same relationship
     * `createBarangay` has with its unique constraint (ADR-0015).
     */
    uniqueIndex("pending_invitations_live_address_key")
      .on(table.municipalityId, table.emailAddress)
      .where(sql`resolved_at is null`),
    /**
     * One dropped scope per member, so §56's list joins this table without a
     * row appearing twice.
     *
     * Partial for the same reason as above, and narrow: only the rows the screen
     * reads are constrained, and the constraint is what lets the join be a plain
     * `left join` rather than a subquery deduplicating rows.
     */
    uniqueIndex("pending_invitations_dropped_member_key")
      .on(table.municipalityId, table.clerkUserId)
      .where(sql`dropped_reason is not null`),
    /**
     * §83's index for the lookup the webhook makes on every accepted
     * membership. The two unique indexes above are partial, so neither serves a
     * read that does not carry their predicate.
     */
    index("pending_invitations_municipality_id_email_address_idx").on(
      table.municipalityId,
      table.emailAddress,
    ),
    /**
     * One inviter, not two: an invitation is a municipal administrator's or a
     * platform administrator's, and a row claiming both would leave §46 with no
     * answer to "in what capacity" (#68).
     *
     * Mutual exclusion rather than "exactly one", and the difference is
     * `invited_by`'s own `set null`: a departed administrator's row may be
     * removed while an invitation they sent is still outstanding, which
     * legitimately leaves a municipal row with neither column set. Requiring one
     * would turn that deletion into a constraint violation, and the capacity is
     * not lost anyway — `invited_by_role` is a snapshot and stays.
     */
    check(
      "pending_invitations_one_inviter",
      sql`not (${table.invitedBy} is not null and ${table.invitedByPlatformActor} is not null)`,
    ),
  ],
);

export type PendingInvitation = typeof pendingInvitations.$inferSelect;
export type NewPendingInvitation = typeof pendingInvitations.$inferInsert;
export type PendingScopeDropReason = (typeof pendingScopeDropReason.enumValues)[number];
