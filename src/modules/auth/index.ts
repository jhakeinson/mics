/**
 * The auth module's public surface.
 *
 * `resolveRequestContext` is the only way a `RequestContext` comes into
 * existence from a request (ADR-0002), and `readAccountStatus` is exported for
 * the phase-5 swap of its source (§56.2), not so a caller can re-check the
 * status a resolved context has already been checked against.
 *
 * How a refusal is reported is `@/lib/auth/refusal` — kept out of this module
 * because it is pure, and because `src/lib/api/route.ts` needs it without
 * needing Clerk or the database.
 */
export { resolveRequestContext, type SessionResolution } from "./session";
export { type SessionRefusalReason } from "@/lib/auth/refusal";
export {
  readAccountStatus,
  ACCOUNT_STATUS_METADATA_KEY,
  type AccountStatus,
} from "./account-status";
