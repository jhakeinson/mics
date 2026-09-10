import { createHash } from "node:crypto";

import { AppError } from "@/lib/errors/app-error";
import type { RequestContext } from "@/lib/auth/request-context";
import type { MaybeScope } from "@/lib/auth/scope";

/**
 * The scope key: the discriminator that makes a read cacheable (ADR-0004).
 *
 * Next's fetch cache keys an entry by the request, and knows nothing about who
 * asked. Resident data is personal information scoped per barangay (PRD §22),
 * so an entry keyed by URL alone would be served to the next caller whatever
 * their scope — a disclosure rather than a stale value. `serverApiFetch`
 * therefore appends this parameter, which widens the key to include the
 * identity the response varies by.
 *
 * It is not a credential and is not treated as one. The handler recomputes it
 * from the hostname-resolved tenant and the Clerk session and refuses anything
 * else, so the parameter can never widen access (CODING_STANDARDS 1.1) — a
 * forged key and a borrowed one are refused exactly as an absent one is, and
 * therefore buy an attacker nothing.
 *
 * Pure, and separate from the resolver that reads a request: the rule is a
 * hash and a comparison, and CODING_STANDARDS 8.1 wants both testable without
 * a request, Clerk or a database.
 */

/** The query parameter the key travels in. */
export const SCOPE_KEY_PARAM = "scopeKey";

/**
 * What a response is allowed to vary by, and therefore what the key covers
 * (ADR-0004): the tenant, what the actor may do, and which rows they may do it
 * to. `permissions` is in there as well as `actorRole` — the role carries them
 * today (§21.2, §21.3), but the check a handler makes is against the
 * permission, and the hash has to cover what the answer depends on rather than
 * what it currently correlates with. Since #59 `actorRole` is the mirrored role
 * and `permissions` the session's claim; the two can disagree while a webhook
 * is in flight, and covering both is what keeps the key honest about the answer
 * rather than about either source.
 *
 * Picked from `RequestContext` so the field names cannot drift from the
 * context's. Nothing makes adding a *new* context field a compile error here,
 * which is why ADR-0004 says in as many words that a new scope dimension means
 * changing this hash.
 *
 * The actor's own id is deliberately *not* one of the inputs: two employees of
 * the same municipality holding the same role, permissions and scope are
 * entitled to the same rows, and keying by user would give the cache nothing
 * to hit.
 */
export type ScopeIdentity = Pick<
  RequestContext,
  "municipalityId" | "actorRole" | "permissions" | "scope"
>;

/**
 * Whether a method's response reaches the fetch cache, and so requires a key.
 *
 * One definition, exported, because `serverApiFetch` decides what to cache and
 * `apiRoute` decides what to require: were the two to drift, a cached read
 * would be one nobody demanded a key of.
 */
export function isCacheableRead(method: string | undefined): boolean {
  const verb = (method ?? "GET").toUpperCase();

  return verb === "GET" || verb === "HEAD";
}

/** The empty field, spelled so it cannot collide with an id or a role. */
const ABSENT = "-";

function scopeField(scope: MaybeScope): string {
  if (scope === null) {
    return ABSENT;
  }

  return scope.kind === "MUNICIPALITY" ? "MUNICIPALITY" : `BARANGAY:${scope.barangayId}`;
}

/**
 * The key for one identity: a hash, so nothing about the actor is legible in a
 * URL, a log line or an access log (PRD §73).
 *
 * Truncated to 32 hex characters. The hash is a cache discriminator, not a
 * signature — the whole digest would only make the URL longer, and a collision
 * would have to be found between two live scopes to gain a stale response the
 * handler still authorizes independently.
 *
 * The fields are serialised as JSON rather than joined by a separator: a role
 * is Clerk's string and could contain any character we picked, and two
 * identities that differ only in where a separator falls must not hash alike.
 */
export function computeScopeKey(identity: ScopeIdentity): string {
  const canonical = JSON.stringify([
    identity.municipalityId ?? ABSENT,
    identity.actorRole ?? ABSENT,
    // Sorted, and a copy: Clerk's order is not ours to depend on, and two
    // actors holding the same grants must land on the same entry.
    [...identity.permissions].sort(),
    scopeField(identity.scope),
  ]);

  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Untrusted input, so a sentinel rather than a throw (CODING_STANDARDS 2.1),
 * and a URL that will not parse reads as no key at all — which refuses the
 * read rather than answering it.
 */
export function readScopeKey(url: string | URL): string | null {
  try {
    return new URL(url).searchParams.get(SCOPE_KEY_PARAM);
  } catch {
    return null;
  }
}

/**
 * Puts *our* key on a URL, dropping any copy the path arrived with.
 *
 * Deleted before it is set, for the reason `src/proxy.ts` deletes the tenant
 * headers before setting them: a value a caller supplied under a name we set
 * for ourselves is an injection, not an input (CODING_STANDARDS 2.2, §80).
 */
export function withScopeKey(url: string | URL, key: string): URL {
  const target = new URL(url);

  target.searchParams.delete(SCOPE_KEY_PARAM);
  target.searchParams.set(SCOPE_KEY_PARAM, key);

  return target;
}

/**
 * The verdict on the key a request carried.
 *
 * `ABSENT` and `MISMATCH` are separate so the log can say which happened — a
 * read written without the parameter is a bug to fix, a mismatch is somebody
 * trying — but they are reported to the caller identically. See
 * `scopeKeyRefusalError`.
 */
export type ScopeKeyVerdict =
  | { readonly kind: "MATCH" }
  | { readonly kind: "NOT_REQUIRED" }
  | { readonly kind: "ABSENT" }
  | { readonly kind: "MISMATCH" };

/**
 * Whether a request may be answered under the identity it resolved to.
 *
 * A read must carry the key: an endpoint reachable without one is a bug
 * (ADR-0004), because its response would be cached under a URL that says
 * nothing about scope. A write is not cached and so is not required to carry
 * one — but a write that carries the wrong one is still refused, since the
 * only thing that can produce a wrong key is somebody else's.
 */
export function verifyScopeKey(
  identity: ScopeIdentity,
  request: { readonly method: string; readonly url: string },
): ScopeKeyVerdict {
  const supplied = readScopeKey(request.url);
  const required = isCacheableRead(request.method);

  if (supplied === null) {
    return required ? { kind: "ABSENT" } : { kind: "NOT_REQUIRED" };
  }

  return supplied === computeScopeKey(identity) ? { kind: "MATCH" } : { kind: "MISMATCH" };
}

/**
 * How a bad key is reported: one code and one message for both verdicts.
 *
 * `VALIDATION_FAILED`, because the parameter is part of the read's contract
 * and a request without a usable one is malformed — and identical for a
 * forgery, so the refusal tells a caller only whether their key is their own
 * request's key. It never becomes an oracle for which municipality a hostname
 * resolves to (CODING_STANDARDS 7.2).
 */
export function scopeKeyRefusalError(verdict: "ABSENT" | "MISMATCH"): AppError {
  return new AppError("VALIDATION_FAILED", {
    detail:
      verdict === "ABSENT"
        ? "A read reached the API without ADR-0004's scope key"
        : "A read supplied a scope key that is not this request's own",
    logFields: { refusalReason: `SCOPE_KEY_${verdict}` },
  });
}
