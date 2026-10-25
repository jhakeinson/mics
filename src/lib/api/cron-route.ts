import { timingSafeEqual } from "node:crypto";

import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors/app-error";

import { reportFailure } from "./failure";

/**
 * The wrapper a scheduled endpoint is written with, and the second route
 * wrapper that runs its handler without a resolved `RequestContext` (PRD §87;
 * ticket #140).
 *
 * Deliberately named, because the exemption is the point — the same argument
 * `clerkWebhookRoute` makes for §16.3's webhook. `apiRoute` exists to make "no
 * handler under `src/app/api` runs without a session" structural, and
 * `tests/unit/api-route-context.test.ts` asserts it over the *directory* so a
 * route added in a later phase is covered the day it lands. A cron endpoint
 * cannot satisfy it: Vercel's scheduler calls it, there is no session, and the
 * request arrives on the deployment URL rather than on a tenant's hostname, so
 * there is no tenant to resolve either. The exemption is therefore this wrapper
 * plus an entry in that test's `UNAUTHENTICATED_ROUTES` — a reviewable diff —
 * rather than a handler that quietly skips the check (CODING_STANDARDS 8.5).
 *
 * What it does *not* skip is anything the exemption has no reason to touch:
 * §85's error contract and §86's correlation id come out of the same
 * `reportFailure` every other route's failures go through, so a run that
 * refused, or one that fell over halfway, answers something an operator can
 * quote out of Vercel's cron log rather than a framework page.
 *
 * **Unlike the webhook's wrapper, this one performs the authorization itself.**
 * `clerkWebhookRoute` cannot: verifying a Svix signature consumes the request
 * body, so a wrapper that did it could not hand the raw request on. A cron
 * secret is a header, and reading a header consumes nothing — so the gate
 * belongs here, where a handler cannot be written that forgets it, which is
 * exactly what `apiRoute` does for every other route in the tree.
 */
export function cronRoute(
  handler: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      requireCronSecret(request);

      return await handler(request);
    } catch (thrown) {
      return reportFailure(thrown, request);
    }
  };
}

/**
 * The header Vercel sends a cron invocation's secret on.
 *
 * Not a header of ours: a project that declares a `CRON_SECRET` environment
 * variable has its value sent automatically as an `Authorization` header, with
 * the `Bearer` prefix, on every cron invocation
 * (https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs, read
 * 2026-09-17). So the shape below is matched rather than chosen — a check
 * against some `x-cron-secret` of our own invention would pass every test
 * anybody wrote for it and refuse every real invocation.
 */
const CRON_AUTHORIZATION_HEADER = "authorization";

/** Vercel's prefix on that header's value, per the same page. */
const CRON_AUTHORIZATION_PREFIX = "Bearer ";

/**
 * Refuses the request unless it presents this deployment's cron secret
 * (criterion 1).
 *
 * `UNAUTHENTICATED` for a missing or wrong secret, which is what it is: the
 * caller failed to prove they are the scheduler. The refusal says nothing about
 * *why* — absent header, wrong scheme, wrong value are one answer — and the
 * detail goes to the log against the request's correlation id (§85, §86,
 * CODING_STANDARDS 7.1). Not `FORBIDDEN`, which would say "you are somebody and
 * you may not", and not `NOT_FOUND`, which would hide an endpoint whose path is
 * checked into a public `vercel.json` anyway.
 *
 * **An unconfigured secret is `INTERNAL_ERROR` rather than a refusal**, exactly
 * as `verifyClerkWebhook` reports an absent signing secret: a deployment that
 * cannot authorize anything is misconfigured on our side, and reporting it as a
 * rejected caller would have an operator hunting through Vercel's cron settings
 * for a fault that is in ours. It also matters that the two cases are not
 * merged in the safe-looking direction: a build in which the variable went
 * missing must not answer "unauthorized" to the scheduler and read as a secret
 * that needs rotating.
 *
 * Compared in constant time. The secret is a credential and `===` on a
 * credential is a timing oracle — and this one is worth the care, because it is
 * reachable from the internet by anybody who can read a `vercel.json`, has no
 * rate limit in front of it, and never changes. Length is compared first and
 * unavoidably leaks; a secret's length is not what protects it, and
 * `timingSafeEqual` throws on unequal lengths rather than answering.
 */
export function requireCronSecret(request: Request): void {
  const secret = serverEnv().CRON_SECRET;

  if (secret === undefined) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "CRON_SECRET is not configured, so no scheduled invocation can be authorized",
      logFields: { failureReason: "CRON_SECRET_ABSENT" },
    });
  }

  const presented = request.headers.get(CRON_AUTHORIZATION_HEADER);

  if (presented === null || !matches(presented, `${CRON_AUTHORIZATION_PREFIX}${secret}`)) {
    throw new AppError("UNAUTHENTICATED", {
      detail: "A scheduled invocation did not present this deployment's cron secret",
      logFields: { refusalReason: "CRON_SECRET_INVALID" },
    });
  }
}

/**
 * Whether the presented header is the expected one, without leaking where it
 * stopped matching.
 *
 * Its own function rather than three lines inline, so the early `return false`
 * for an unequal length cannot be mistaken for a short-circuit somebody should
 * tidy into the comparison: `timingSafeEqual` throws on unequal lengths, so the
 * length check is mandatory and is the one thing here that does leak.
 */
function matches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");

  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
}
