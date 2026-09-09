import { cache } from "react";

import { db } from "@/db/client";

import { findActorMemberships, type MirroredMembership } from "./repository";

/**
 * The current actor's mirrored memberships (PRD §16.2), read once per request.
 *
 * Two callers ask, at two different points of one resolution: the §16.5 status
 * check, which runs before the hostname is resolved, and the actor row that
 * names `actor_id`, `actor_role` and the barangay scope once §20's
 * reconciliation has settled which organization serves the request. ADR-0002
 * says the context is resolved once per request, and that has to mean one query
 * rather than one per caller — so the read is here, memoized, instead of being
 * repeated at each question.
 *
 * `cache` and not a module-level variable, for the same reason `currentTenant`
 * and `resolveRequestContext` use it: the process serves every tenant's
 * requests, and a value cached across them would hand one actor's memberships
 * to another's request.
 */
export const actorMemberships: (
  clerkUserId: string,
) => Promise<MirroredMembership[]> = cache(async (clerkUserId: string) =>
  findActorMemberships(db, clerkUserId),
);
