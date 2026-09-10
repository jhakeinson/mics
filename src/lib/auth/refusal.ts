import { AppError } from "@/lib/errors/app-error";
import type { ErrorCode } from "@/lib/errors/codes";

/**
 * Why session resolution refused a request, and what the caller is told about
 * it. Pure and free of Clerk and the database, so the whole disclosure
 * question is testable without either (CODING_STANDARDS 8.1); the resolution
 * that produces these lives in `src/modules/auth/session.ts`.
 */

/**
 * The reason exists for the log, not for the caller: the reasons a tenant
 * request can fail all report the *same* contract failure, so a response
 * cannot be read as an answer about which municipalities exist
 * (CODING_STANDARDS 7.2, PRD §15).
 */
export type SessionRefusalReason =
  /** No Clerk session at all. */
  | "UNAUTHENTICATED"
  /** Deactivated in MICS while holding a still-valid token (§16.5, §56.2). */
  | "ACCOUNT_INACTIVE"
  /** The hostname names no tenant (§13). */
  | "NO_TENANT"
  /** A tenant hostname, and a session with no active organization to reconcile (§20). */
  | "NO_ACTIVE_ORGANIZATION"
  /** A tenant hostname the actor holds no membership of (§15, §20.1). */
  | "NOT_A_MEMBER"
  /**
   * Clerk asserts the membership and the mirror has no row for it (§16.2).
   *
   * A member whose `organizationMembership.created` has not landed yet has no
   * `users` row, and therefore no actor to name in an audit entry (§46) and no
   * barangay to scope by (§22.1). Refused rather than served with both guessed:
   * inventing an actor or widening a barangay role to the whole municipality
   * would be inventing authority (CODING_STANDARDS 1.4).
   */
  | "NOT_MIRRORED"
  /**
   * The municipality resolved but carries no `clerk_org_id`, so there is
   * nothing to reconcile against. A half-provisioned tenant (ADR-0005), not a
   * decision about the actor.
   */
  | "TENANT_NOT_PROVISIONED";

/**
 * How each refusal is reported.
 *
 * The five tenant refusals share `NOT_FOUND` — status, message and all — so
 * "that municipality is not one of yours" and "no such municipality" are
 * indistinguishable on the wire (§15, CODING_STANDARDS 7.2). The other two are
 * statements about the caller's own session and disclose nothing about
 * tenants, which is why they may differ; resolution checks both *before* the
 * hostname, so an anonymous or deactivated prober gets the same answer on
 * every hostname.
 */
export const REFUSAL_CODES: Record<SessionRefusalReason, ErrorCode> = {
  UNAUTHENTICATED: "UNAUTHENTICATED",
  ACCOUNT_INACTIVE: "FORBIDDEN",
  NO_TENANT: "NOT_FOUND",
  NO_ACTIVE_ORGANIZATION: "NOT_FOUND",
  NOT_A_MEMBER: "NOT_FOUND",
  NOT_MIRRORED: "NOT_FOUND",
  TENANT_NOT_PROVISIONED: "NOT_FOUND",
};

/**
 * The refusal as a thrown failure: the caller gets the contract's plain
 * message, the reason goes to the log beside the correlation id (§85, §86).
 */
export function sessionRefusalError(reason: SessionRefusalReason): AppError {
  return new AppError(REFUSAL_CODES[reason], {
    detail: `Session resolution refused the request: ${reason}`,
    logFields: { refusalReason: reason },
  });
}
