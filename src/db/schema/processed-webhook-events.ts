import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The ledger that makes an at-least-once webhook exactly-once (ADR-0005).
 *
 * Clerk delivers through Svix, which retries: the same event arrives more than
 * once, and the mirror update it carries is not naturally idempotent — an
 * `organizationMembership.updated` applied twice is harmless, but nothing in
 * the payload says which delivery this is. The Svix message id does, so it is
 * recorded here **in the same transaction** as the mirror write (§84,
 * CODING_STANDARDS 4.2): either both land or neither does, and a redelivery
 * finds the id already present and does nothing.
 *
 * Not tenant-owned, and deliberately without a `municipality_id`. A message id
 * is unique across the whole Clerk instance, and an event refused *before* a
 * municipality could be resolved — an organization no municipality claims, a
 * payload that does not parse — still has to be recorded as seen or it would be
 * retried forever. There is nothing here to leak across tenants: the row is an
 * opaque id and an event type.
 */
export const processedWebhookEvents = pgTable("processed_webhook_events", {
  /**
   * The Svix message id, straight from the `svix-id` header — the primary key,
   * because "have we applied this one" is the only question this table is
   * asked, and a unique index is the whole mechanism.
   */
  id: text("id").primaryKey(),
  /** Clerk's event type, for the operator reading this table rather than for any query. */
  eventType: text("event_type").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ProcessedWebhookEvent = typeof processedWebhookEvents.$inferSelect;
