import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { clerkWebhookRoute } from "@/lib/api/webhook-route";
import { correlationId } from "@/lib/logging/server";
import {
  applyMembershipEvent,
  readWebhookEvent,
  recordUnmirroredEvent,
  retirePendingInvitation,
  verifyClerkWebhook,
  type WebhookDeliveryOutcome,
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
 * belong at one URL. An event this handler does not act on is recorded as
 * processed and answered 200, so a Clerk endpoint subscribed to more than the
 * events below does not accumulate retries.
 *
 * Two kinds of event are acted on. The three membership events are the mirror's
 * (§16.2), and `organizationInvitation.revoked` retires the pending scope of an
 * invitation that will never be accepted (#66, ADR-0017) — the same endpoint,
 * because it is the same signature and the same ledger. The Svix endpoint has to
 * be subscribed to it: without that, a revoked invitation's row simply waits for
 * its expiry, which is correct but tidier if it does not
 * (`docs/runbooks/local-webhooks.md`).
 *
 * `transactionalDb()`, not the pooled `db`: the ledger claim and the mirror
 * write are one transaction, which the default driver cannot open at all
 * (§84, CODING_STANDARDS 4.2, 4.3).
 */

/** What the delivery did. Clerk reads the status code; this is for an operator's log. */
type WebhookOutcomePayload = {
  outcome: WebhookDeliveryOutcome;
};

export const POST = clerkWebhookRoute(async (request) => {
  const { messageId, payload } = await verifyClerkWebhook(request);
  const { eventType, membership, invitation } = readWebhookEvent(payload);

  if (invitation !== null) {
    const retired = await retirePendingInvitation(
      transactionalDb(),
      messageId,
      eventType,
      invitation.clerkInvitationId,
    );

    return apiSuccess<WebhookOutcomePayload>({ outcome: retired });
  }

  if (membership === null) {
    await recordUnmirroredEvent(transactionalDb(), messageId, eventType);

    return apiSuccess<WebhookOutcomePayload>({ outcome: "IGNORED" });
  }

  const outcome = await applyMembershipEvent(transactionalDb(), {
    messageId,
    event: membership,
    // §86's id, read here and passed in: a scope this delivery could not apply
    // is audited (§46), and the module takes it as data rather than reaching
    // for `next/headers` of its own (ADR-0002).
    correlationId: await correlationId(),
  });

  return apiSuccess<WebhookOutcomePayload>({ outcome });
});
