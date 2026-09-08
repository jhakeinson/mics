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

import { apiFailure, readApiResponse, toApiResult, type ApiResult } from "./result";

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
 * A server component's door to `/api/*`. Same contract as `apiFetch`, but the
 * URL is absolute and the inbound request's identity travels with it —
 * without that forwarding the self-call arrives unauthenticated and
 * tenant-less, and every read in the system fails (ADR 0001).
 */
export async function serverApiFetch<T>(
  path: string,
  init: RequestInit = {},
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

  const response = await fetch(url, {
    ...init,
    headers,
    // After `init`, not before: until a read carries ADR 0004's verified scope
    // key, the fetch cache would key a resident's data by URL alone and serve
    // it to the next caller, so a caller may not opt back in yet.
    cache: "no-store",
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
