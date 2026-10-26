import { verifyWebhook } from "@clerk/nextjs/webhooks";
import type { NextRequest } from "next/server";

import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors/app-error";

/**
 * The one thing that makes the mirror's only writer trustworthy: Clerk's Svix
 * signature over the raw request body (PRD §16.3).
 *
 * This route answers without a session — there is no actor and no hostname to
 * resolve a tenant from — so the signature is the entire authorization for it.
 * An unsigned or wrongly signed request writes nothing, which is what keeps the
 * mirror unwritable by anyone but Clerk.
 *
 * Its own file, and the only one in the codebase that imports Clerk's webhook
 * verifier, for the reason `tests/unit/clerk-sdk-boundary.test.ts` pins: the
 * signature is verified once, by the SDK, and never by a hand-rolled HMAC —
 * a second implementation of a signature check is a second thing that can be
 * subtly wrong.
 */

/** Svix's delivery id, and the key `processed_webhook_events` is on (ADR-0005). */
export const SVIX_MESSAGE_ID_HEADER = "svix-id";

export type VerifiedWebhook = {
  readonly messageId: string;
  /**
   * The verified event, still `unknown`: `readMembershipEvent` decides what
   * shape it is, in one place (CODING_STANDARDS 2.4).
   */
  readonly payload: unknown;
};

/**
 * Verifies the request and returns what it carried, or throws the refusal.
 *
 * `UNAUTHENTICATED` for a bad or absent signature, which is what it is: the
 * caller failed to prove who they are. The refusal says nothing about *why* —
 * a missing header, a stale timestamp and a wrong digest are one answer — and
 * the detail goes to the log against the request's correlation id (§85, §86,
 * CODING_STANDARDS 7.1).
 *
 * An unconfigured signing secret is `INTERNAL_ERROR` rather than a refusal: a
 * deployment that cannot verify anything is misconfigured on our side, and
 * reporting it as a rejected signature would have an operator looking at
 * Clerk's dashboard for a fault that is in ours. Read through `serverEnv()`
 * rather than left to the SDK's own `process.env` lookup
 * (CODING_STANDARDS 3.1), which is also what makes the absence visible here
 * instead of arriving as a thrown string from inside the SDK.
 */
export async function verifyClerkWebhook(request: Request): Promise<VerifiedWebhook> {
  const signingSecret = serverEnv().CLERK_WEBHOOK_SIGNING_SECRET;

  if (signingSecret === undefined) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "CLERK_WEBHOOK_SIGNING_SECRET is not configured, so no webhook can be verified",
      logFields: { failureReason: "WEBHOOK_SECRET_ABSENT" },
    });
  }

  const messageId = request.headers.get(SVIX_MESSAGE_ID_HEADER)?.trim();

  if (!messageId) {
    // Checked here as well as inside the verifier, because the id is what the
    // ledger is keyed by: a verified event with no delivery id could not be
    // recorded as processed, so there would be nothing to make it idempotent.
    throw new AppError("UNAUTHENTICATED", {
      detail: `A webhook arrived with no ${SVIX_MESSAGE_ID_HEADER} header`,
      logFields: { refusalReason: "WEBHOOK_MESSAGE_ID_ABSENT" },
    });
  }

  try {
    // Passed through, and cast rather than wrapped. `verifyWebhook` declares a
    // `NextRequest` while the request a route handler receives *is* one at
    // runtime, so this is a type-level narrowing and nothing more.
    //
    // It used to be `new NextRequest(request)`, which type-checks, passes every
    // test, and cannot verify a single real webhook: under the running server
    // the re-wrapped object is not the `NextRequest` the SDK's own bundle
    // closes over, and reading it throws "Cannot read private member #state
    // from an object whose class did not declare it" — which arrives here as an
    // invalid signature, the one refusal that looks like Clerk's fault rather
    // than ours. Vitest and plain Node resolve one copy of the class, so the
    // wrapper works there; the dev and production servers do not. Nothing may
    // consume the body first either way: the raw bytes are what is signed.
    const verified = await verifyWebhook(request as NextRequest, { signingSecret });

    return { messageId, payload: verified };
  } catch (cause) {
    throw new AppError("UNAUTHENTICATED", {
      detail: "A webhook's Svix signature did not verify",
      // An unverified delivery id is arbitrary client text, not diagnostic data.
      logFields: { refusalReason: "WEBHOOK_SIGNATURE_INVALID" },
      cause,
    });
  }
}
