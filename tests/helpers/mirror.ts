import { eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { municipalities, users } from "@/db/schema";

/**
 * A mirror row for a signed-in actor (PRD §16.2).
 *
 * Session resolution reads `users` for the actor's status, their `actor_id` and
 * `actor_role`, and the barangay their scope narrows by (§16.5, §46, §22.1), so
 * a suite that signs a Clerk session in has to mirror the membership Clerk is
 * pretending to assert — otherwise the request is refused as `NOT_MIRRORED`,
 * which is the point of that refusal rather than a nuisance.
 *
 * Written directly rather than through `applyMembershipEvent` on purpose: the
 * webhook path is `tests/integration/clerk-membership-webhook.test.ts`'s
 * subject, and a suite about session resolution should not depend on it to set
 * a fixture up. Idempotent through the same unique key the webhook upserts on,
 * so a `beforeEach` may call it freely.
 */
export async function mirrorMembership(
  db: SchemaDatabase,
  member: {
    /** Omitted, it is resolved from `clerkOrgId` the way the webhook resolves it. */
    municipalityId?: string;
    clerkOrgId: string;
    clerkUserId: string;
    role?: string;
    barangayId?: string | null;
    status?: "ACTIVE" | "INACTIVE";
  },
): Promise<string> {
  const municipalityId = member.municipalityId ?? (await tenantOf(db, member.clerkOrgId));

  const values = {
    municipalityId,
    clerkOrgId: member.clerkOrgId,
    clerkUserId: member.clerkUserId,
    role: member.role ?? "org:municipal_employee",
    barangayId: member.barangayId ?? null,
    status: member.status ?? ("ACTIVE" as const),
    lastEventAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  const [row] = await db
    .insert(users)
    .values(values)
    .onConflictDoUpdate({
      target: [users.clerkOrgId, users.clerkUserId],
      set: {
        municipalityId: values.municipalityId,
        role: values.role,
        barangayId: values.barangayId,
        status: values.status,
      },
    })
    .returning({ id: users.id });

  return row!.id;
}

/** The municipality that claims an organization — `findMunicipalityIdByClerkOrgId`'s job. */
async function tenantOf(db: SchemaDatabase, clerkOrgId: string): Promise<string> {
  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.clerkOrgId, clerkOrgId))
    .limit(1);

  if (!row) {
    throw new Error(`No municipality claims ${clerkOrgId}; set clerk_org_id first.`);
  }

  return row.id;
}
