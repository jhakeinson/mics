import { z } from "zod";

import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { listMunicipalityBarangays } from "@/modules/barangays";
import { requireInvitableMunicipality } from "@/modules/users";

import {
  barangayPayload,
  type BarangayListPayload,
} from "@/app/api/barangays/payload";

/**
 * One municipality's barangays, read from the platform side (PRD §55, §21.4;
 * #68).
 *
 * It exists for §21.4's invitation and for nothing else: a platform
 * administrator choosing the invitee's scope in the same action needs the list
 * to choose from, and there is no hostname to reach `GET /api/barangays` on —
 * that route is the *tenant's*, resolved from its own hostname, and a platform
 * request has no tenant (§20.2).
 *
 * `municipality.read` and not a permission of its own. The barangays are part
 * of what reading a municipality means from the platform side, and §21.4's list
 * is deliberately short: a permission per read would make the matrix describe
 * routes rather than capabilities.
 *
 * The municipality is resolved through `requireInvitableMunicipality` rather
 * than looked up loosely, so this read and the invitation that follows it agree
 * about which municipalities can be invited into — a picker offering a roster
 * for a municipality the invitation then refuses would be a screen contradicting
 * its own route.
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
const idSchema = z.uuid();

export const GET = platformRoute(
  "municipality.read",
  async (
    context,
    _request,
    routeContext: RouteContext<"/api/municipalities/[id]/barangays">,
  ) => {
    const municipalityId = idSchema.parse((await routeContext.params).id);
    const municipality = await requireInvitableMunicipality(context, db, municipalityId);
    const barangays = await listMunicipalityBarangays(context, db, municipality.id);

    return apiSuccess<BarangayListPayload>({
      barangays: barangays.map(barangayPayload),
    });
  },
);
