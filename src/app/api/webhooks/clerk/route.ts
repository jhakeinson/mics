import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { clerkWebhookRoute } from "@/lib/api/webhook-route";
import {
  applyMembershipEvent,
  readWebhookEvent,
  recordUnmirroredEvent,
  verifyClerkWebhook,
  type MembershipMirrorOutcome,
} from "@/modules/users";

/**
 * Clerk's webhook endpoint, and the users mirror's only writer (PRD §16.2,
 * §16.3).
 *
 * The one route in `src/app/api` that answers without a session, which is why
 * it is written with `clerkWebhookRoute` and listed in
 * `tests/unit/api-route-context.test.ts`'s `UNAUTHENTICATED_ROUTES`. Its
 * authorization is the Svix signature over the raw body: no signature, no
 * write, and the mirror is unwritable by anyone but Clerk.
 *
 * One endpoint for every event type rather than one route per event, because
 * Svix signs and retries per *delivery*: the message id that makes a delivery
 * idempotent is a property of the request, so the ledger and the verification
 * belong at one URL. An event this phase does not mirror is recorded as
 * processed and answered 200, so a Clerk endpoint subscribed to more than the
 * three membership events does not accumulate retries.
 *
 * `transactionalDb()`, not the pooled `db`: the ledger claim and the mirror
 * write are one transaction, which the default driver cannot open at all
 * (§84, CODING_STANDARDS 4.2, 4.3).
 */

/** What the delivery did. Clerk reads the status code; this is for an operator's log. */
type WebhookOutcomePayload = {
  outcome: MembershipMirrorOutcome | "IGNORED";
};

export const POST = clerkWebhookRoute(async (request) => {
  const { messageId, payload } = await verifyClerkWebhook(request);
  const { eventType, membership } = readWebhookEvent(payload);

  if (membership === null) {
    await recordUnmirroredEvent(transactionalDb(), messageId, eventType);

    return apiSuccess<WebhookOutcomePayload>({ outcome: "IGNORED" });
  }

  const outcome = await applyMembershipEvent(transactionalDb(), {
    messageId,
    event: membership,
  });

  return apiSuccess<WebhookOutcomePayload>({ outcome });
});
