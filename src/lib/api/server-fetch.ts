import { headers as inboundHeaders } from "next/headers";

import { GENERIC_ERROR_CODE } from "@/lib/errors/codes";
import {
  CORRELATION_HEADER,
  PARENT_CORRELATION_HEADER,
  readCorrelationId,
} from "@/lib/logging/correlation";
import { requestLogger } from "@/lib/logging/server";
import { normalizeHostname } from "@/lib/tenant/hostname";
import { TENANT_HEADER_NAMES } from "@/lib/tenant/headers";
import type { RequestContext } from "@/lib/auth/request-context";
import { resolveRequestContext } from "@/modules/auth";

import { apiFailure, readApiResponse, toApiResult, type ApiResult } from "./result";
import { computeScopeKey, isCacheableRead, withScopeKey } from "./scope-key";
import { tenantCacheTags, type TenantCacheSection } from "./tenant-cache";

/**
 * The headers a self-call carries, and nothing else.
 *
 * The cookie makes the call arrive as the real user and the tenant headers
 * make it arrive in the real tenant (ADR 0001's amendment). Everything else
 * the client sent — its `authorization`, its `user-agent`, whatever a proxy
 * added — is the outer request's business, not ours.
 *
 * The correlation id is forwarded for the paths the middleware's matcher
 * skips, where nothing else would set one; where the middleware does run it
 * mints a fresh id for the self-call, so `PARENT_CORRELATION_HEADER` below is
 * what actually ties the two hops together in the log (PRD §86).
 */
const FORWARDED_HEADERS = ["cookie", CORRELATION_HEADER, ...TENANT_HEADER_NAMES] as const;

const PORT_PATTERN = /^\d{1,5}$/;

/**
 * Local development serves every tenant off `*.localhost` (PRD §10), which no
 * proxy fronts, so there is no `x-forwarded-proto` to read and https would
 * fail to connect.
 */
function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1";
}

/** A proxy chain appends to these, oldest first; the first hop is the client's. */
function firstHop(value: string | null): string | null {
  return value?.split(",")[0]?.trim() || null;
}

/**
 * Splits an authority into the hostname `normalizeHostname` has validated and
 * the port as sent. The port is checked separately because normalization
 * discards it, and an unchecked one would let `mics.test:3000/evil` past as an
 * origin.
 *
 * A bracketed IPv6 authority never reaches the port check: `normalizeHostname`
 * unwraps the brackets and its hostname pattern then rejects the colons. We
 * serve names, not addresses, so that is left as it is rather than widened.
 */
function parseAuthority(raw: string): { hostname: string; authority: string } | null {
  const hostname = normalizeHostname(raw);

  if (!hostname) {
    return null;
  }

  const colon = raw.trim().indexOf(":");

  if (colon === -1) {
    return { hostname, authority: hostname };
  }

  const port = raw.trim().slice(colon + 1);

  return PORT_PATTERN.test(port) ? { hostname, authority: `${hostname}:${port}` } : null;
}

/**
 * The absolute origin of the request currently being served, so a server
 * component can call our own API (ADR 0001's amendment).
 *
 * Throws rather than falling back to a configured or localhost origin: the
 * hostname *is* the tenant (CODING_STANDARDS 1.1), so a guessed origin would
 * read another municipality's data or none at all.
 *
 * This is the one place a malformed host is not answered with a sentinel
 * (2.1). The rule exists so untrusted input cannot raise an exception where a
 * refusal would do — but there is no safe value to return here, and a hostname
 * the platform cannot serve is a deployment fault, so the caller is told
 * loudly. `serverApiFetch` logs it before it propagates.
 */
export function resolveSelfOrigin(headers: Headers): string {
  const raw = firstHop(headers.get("x-forwarded-host")) ?? firstHop(headers.get("host"));

  if (!raw) {
    return failMissingHost("no x-forwarded-host or host header");
  }

  const parsed = parseAuthority(raw);

  if (!parsed) {
    return failMissingHost(`unusable host: ${JSON.stringify(raw)}`);
  }

  const forwardedProto = firstHop(headers.get("x-forwarded-proto"))?.toLowerCase();
  // A scheme we do not speak is a proxy quirk, not an unresolvable host: the
  // host is right there, so fall back to the default rather than failing a
  // render over it.
  const protocol =
    forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : isLocalHostname(parsed.hostname)
        ? "http"
        : "https";

  return `${protocol}://${parsed.authority}`;
}

function failMissingHost(reason: string): never {
  throw new Error(`Cannot resolve this request's own origin (${reason})`);
}

/**
 * What a caller may say about a read beyond the request itself.
 *
 * `tags` names the coarse sections of the tenant's data the read draws on, and
 * they are turned into tenant-prefixed cache tags here rather than written out
 * at the call site: a tag naming another municipality is then not something a
 * caller can spell (ADR-0004, CODING_STANDARDS 1.2).
 */
export type ServerFetchInit = RequestInit & {
  readonly tags?: readonly TenantCacheSection[];
};

/**
 * The scope key for the request being served, or null when it resolved to no
 * actor at all.
 *
 * Exported for the browser half of a page: a client component reading `/api/*`
 * through `apiFetch` cannot compute the key — the inputs are server-side — so
 * a server component hands it one. That is safe precisely because the key
 * grants nothing: the handler recomputes it and refuses anything else
 * (ADR-0004, CODING_STANDARDS 1.1).
 */
export async function currentScopeKey(): Promise<string | null> {
  const resolution = await resolveRequestContext();

  return resolution.kind === "RESOLVED" ? computeScopeKey(resolution.context) : null;
}

/**
 * How a read is cached, which is the whole of ADR-0004 in one decision.
 *
 * A tenant's read is cacheable: the scope key is on the URL, so two scopes
 * cannot collide, and the tenant's tags let a write invalidate the entry.
 *
 * Nothing else is. A request whose resolution refused has no actor to key an
 * entry by, and a read on the platform's own hostname has no tenant to key or
 * tag one by — every platform actor resolves to the same "no tenant, no role,
 * no scope" identity (§8.1, §20.2), so an entry there would be shared between
 * a `super_admin` and somebody who is not one, and a cache hit does not reach
 * the handler that re-reads the §21.1 grant (CODING_STANDARDS 1.6). Both cases
 * override a caller that asked for `force-cache`: there is no safe entry to
 * write, so none is written.
 *
 * A write is left exactly as the caller wrote it. Nothing here caches a
 * mutation on its behalf.
 */
function cacheOptions(
  init: RequestInit,
  tags: readonly TenantCacheSection[],
  context: RequestContext | null,
): RequestInit {
  if (!isCacheableRead(init.method)) {
    return {};
  }

  if (context === null || context.municipalityId === null) {
    return { cache: "no-store" };
  }

  return {
    cache: init.cache ?? "force-cache",
    next: { tags: tenantCacheTags(context.municipalityId, tags) },
  };
}

/**
 * A server component's door to `/api/*`. Same contract as `apiFetch`, but the
 * URL is absolute and the inbound request's identity travels with it —
 * without that forwarding the self-call arrives unauthenticated and
 * tenant-less, and every read in the system fails (ADR 0001).
 *
 * The read is cached, and ADR-0004's scope key is what makes that safe: it is
 * appended here from the resolved context and verified by the handler, which
 * refuses a read that arrives without one.
 */
export async function serverApiFetch<T>(
  path: string,
  init: ServerFetchInit = {},
): Promise<ApiResult<T>> {
  if (!path.startsWith("/")) {
    throw new Error(`serverApiFetch expects a relative API path, received: ${path}`);
  }

  const incoming = await inboundHeaders();
  const correlationId = readCorrelationId(incoming);

  let url: string;

  try {
    url = `${resolveSelfOrigin(incoming)}${path}`;
  } catch (thrown) {
    await logFailedRead("Self-call to the API has no origin to call", {
      path,
      correlationId,
      errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
    });

    throw thrown;
  }

  const headers = new Headers();

  for (const name of FORWARDED_HEADERS) {
    const value = incoming.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  headers.set("accept", "application/json");
  headers.set(PARENT_CORRELATION_HEADER, correlationId);

  for (const [name, value] of new Headers(init.headers)) {
    headers.set(name, value);
  }

  const resolution = await resolveRequestContext();
  const context = resolution.kind === "RESOLVED" ? resolution.context : null;
  // A key of our own, replacing any the path arrived with. A resolution that
  // refused has no identity to key by, and the handler refuses the call for
  // the same reason a moment later — under the code that says so, rather than
  // under the malformed-read one.
  const target = context === null ? new URL(url) : withScopeKey(url, computeScopeKey(context));

  const { tags = [], ...requestInit } = init;

  const response = await fetch(target, {
    ...requestInit,
    headers,
    // After `init`, so the cache decision below is the one that stands.
    ...cacheOptions(requestInit, tags, context),
  }).catch(() => null);

  if (!response) {
    await logFailedRead("Self-call to the API did not connect", { path, correlationId });

    return apiFailure("NETWORK_ERROR", correlationId);
  }

  try {
    const outcome = await readApiResponse<T>(response);

    // A handler's own failure is already logged with its detail by `apiRoute`.
    // A body that was not the contract at all is the one outcome nobody has
    // recorded, so it is recorded here (PRD §86).
    if (outcome.kind === "malformed") {
      await logFailedRead("Self-call to the API returned an unreadable body", {
        path,
        status: outcome.status,
        correlationId,
      });
    }

    return toApiResult(outcome);
  } catch {
    await logFailedRead("Self-call to the API failed mid-body", { path, correlationId });

    return apiFailure(GENERIC_ERROR_CODE, correlationId);
  }
}

async function logFailedRead(message: string, fields: Record<string, unknown>): Promise<void> {
  const logger = await requestLogger();

  logger.error(message, fields);
}
