import { headers as inboundHeaders } from "next/headers";

import { GENERIC_ERROR_CODE } from "@/lib/errors/codes";
import {
  CORRELATION_HEADER,
  readCorrelationId,
  UNKNOWN_CORRELATION_ID,
} from "@/lib/logging/correlation";
import { requestLogger } from "@/lib/logging/server";
import { normalizeHostname } from "@/lib/tenant/hostname";
import { TENANT_HEADER_NAMES } from "@/lib/tenant/headers";

import { apiFailureResult, readApiResponse, type ApiResult } from "./result";

/**
 * The headers a self-call carries, and nothing else.
 *
 * The cookie makes the call arrive as the real user; the tenant headers make
 * it arrive in the real tenant; the correlation id keeps the hop on the same
 * log thread (ADR 0001's amendment, PRD §86). Everything else the client sent
 * — its `authorization`, its `user-agent`, whatever a proxy added — is the
 * outer request's business, not ours.
 */
const FORWARDED_HEADERS = ["cookie", CORRELATION_HEADER, ...TENANT_HEADER_NAMES] as const;

const PORT_PATTERN = /^\d{1,5}$/;

/**
 * Local development serves every tenant off `*.localhost` (PRD §10), which no
 * proxy fronts, so there is no `x-forwarded-proto` to read and https would
 * fail to connect.
 */
function isLocalHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "::1"
  );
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
 */
function parseAuthority(raw: string): { hostname: string; authority: string } | null {
  const hostname = normalizeHostname(raw);

  if (!hostname) {
    return null;
  }

  const trimmed = raw.trim().toLowerCase();
  // An IPv6 host arrives bracketed, so the port colon is the one after "]".
  const bracketed = trimmed.startsWith("[");
  const host = bracketed ? `[${hostname}]` : hostname;
  const colon = bracketed ? trimmed.indexOf("]") + 1 : trimmed.indexOf(":");

  if (colon <= 0 || trimmed[colon] !== ":") {
    return { hostname, authority: host };
  }

  const port = trimmed.slice(colon + 1);

  return PORT_PATTERN.test(port) ? { hostname, authority: `${host}:${port}` } : null;
}

/**
 * The absolute origin of the request currently being served, so a server
 * component can call our own API (ADR 0001's amendment).
 *
 * Throws rather than falling back to a configured or localhost origin: the
 * hostname *is* the tenant (CODING_STANDARDS 1.1), so a guessed origin would
 * read another municipality's data or none at all. A request with no usable
 * host is a misconfigured deployment, not untrusted input, and 2.1's
 * return-a-sentinel rule does not apply to it.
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

  if (forwardedProto && forwardedProto !== "http" && forwardedProto !== "https") {
    return failMissingHost(`unsupported forwarded host protocol: ${JSON.stringify(forwardedProto)}`);
  }

  const protocol = forwardedProto ?? (isLocalHostname(parsed.hostname) ? "http" : "https");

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
  const url = `${resolveSelfOrigin(incoming)}${path}`;

  const headers = new Headers();

  for (const name of FORWARDED_HEADERS) {
    const value = incoming.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  headers.set("accept", "application/json");

  for (const [name, value] of new Headers(init.headers)) {
    headers.set(name, value);
  }

  const response = await fetch(url, {
    // Until a read carries ADR 0004's verified scope key, the fetch cache
    // would key a resident's data by URL alone and serve it to the next
    // caller. Opt in per call once that key exists.
    cache: "no-store",
    ...init,
    headers,
  }).catch(() => null);

  const correlationId = readCorrelationId(incoming);

  if (!response) {
    await logFailedRead("Self-call to the API did not connect", { path, correlationId });

    return apiFailureResult<T>("NETWORK_ERROR", correlationId);
  }

  try {
    const result = await readApiResponse<T>(response);

    // A handler's own failure is already logged with its detail by `apiRoute`;
    // a body that is not the contract at all is not, and is the one shape no
    // one else will record (PRD §86).
    if (!result.ok && result.error.correlationId === UNKNOWN_CORRELATION_ID) {
      await logFailedRead("Self-call to the API returned an unreadable body", {
        path,
        status: response.status,
        correlationId,
      });
    }

    return result;
  } catch {
    await logFailedRead("Self-call to the API failed mid-body", { path, correlationId });

    return apiFailureResult<T>(GENERIC_ERROR_CODE, correlationId);
  }
}

async function logFailedRead(message: string, fields: Record<string, unknown>): Promise<void> {
  const logger = await requestLogger();

  logger.error(message, fields);
}
