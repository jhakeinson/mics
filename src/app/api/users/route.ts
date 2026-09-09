import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { listMunicipalityUsers } from "@/modules/users";
import { userListQuery } from "@/modules/users/contract";

import { requireUserReader } from "./authorize";
import { userPayload, type UserListPayload } from "./payload";

/**
 * The municipality's staff (PRD §56, §62; #61).
 *
 * It reads the mirrored `users` table and not Clerk's API, which is §16.2's
 * whole reason for existing: filtering, sorting and pagination over that API is
 * impractical at this scale, and every one of the three happens in the query
 * here rather than in the page (CODING_STANDARDS 4.7).
 *
 * There is no municipality id in the path, the query string or the body. The
 * repository applies the tenant predicate itself from the resolved context
 * (§61, CODING_STANDARDS 1.1, 1.2), so a `municipalityId` arriving anywhere in
 * the request takes no part in the answer (§14, §80) and a user of another
 * municipality cannot appear however the request is shaped.
 *
 * `org:user:read` — and the actor's scope decides *which* staff: a municipal
 * administrator sees the municipality's, a barangay administrator sees their
 * own barangay's. Both go through the same predicate; see `./authorize`.
 */

/** The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3). */
export const GET = apiRoute(async (context, request) => {
  const scoped = requireUserReader(context);

  // Unknown parameters are dropped rather than rejected — zod strips what the
  // schema does not name. A `municipalityId` a caller appends is one of them.
  const query = userListQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const page = await listMunicipalityUsers(scoped, db, query);

  return apiSuccess<UserListPayload>({
    users: page.users.map(userPayload),
    total: page.total,
    limit: query.limit,
    offset: query.offset,
  });
});
