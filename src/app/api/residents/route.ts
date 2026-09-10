import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { registerResident, resolveClassificationBasis } from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";
import { registerResidentInput } from "@/modules/residents/contract";

import { maySeeMobileNumber, requireResidentRegistrar } from "./authorize";
import { residentPayload, type ResidentPayload } from "./payload";

/**
 * Registering a resident (PRD §38, §45, §62) — the registry's first write,
 * through the same pipeline every other tenant surface uses (ADR-0001).
 *
 * There is no municipality and no barangay anywhere in this request: not in
 * the path, not in the query string, and not in the body, whose contract has
 * no field for either. The row's municipality is the hostname-resolved tenant
 * and its barangay is the actor's own scope, both written by the repository
 * from the resolved context (§14, §22.1, §61, CODING_STANDARDS 1.1, 1.2). A
 * clerk cannot file a record against another unit however the request is
 * shaped, because there is nothing in it that names one (§80).
 *
 * `201`, and `transactionalDb()` rather than the pooled client: the code
 * allocation, the row and its audit row share one transaction, which the
 * `neon-http` driver cannot open (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(async (context, request) => {
  const barangay = await requireResidentRegistrar(context);

  // Parsed before the transaction opens, so a malformed body is refused with
  // nothing written, no code spent and nothing to roll back
  // (CODING_STANDARDS 2.4). A field-level refusal reaches the form as a
  // message against the offending input, with everything else still typed
  // (§85).
  const input = registerResidentInput.parse(await readJsonBody(request));
  const resident = await registerResident(barangay, transactionalDb(), input);

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. The `residents` section plus
  // the tenant-wide tag ADR-0004 always flushes, because a registration
  // changes the barangay's roster, the municipality's counts and — once
  // Phase 7 lands — its duplicate candidates.
  revalidateTenantCache(barangay, ["residents"]);

  // §40's reading of the resident just filed, from this municipality's own
  // thresholds (#75). Outside the transaction and after it: the thresholds are
  // configuration the registration neither reads nor changes, and deriving the
  // classification inside the write would hold the code counter's lock over a
  // query that has nothing to do with allocating a code.
  //
  // The pooled `db` rather than the transactional client the write needed: a
  // single read opens no transaction, so it belongs on the pooler
  // (CODING_STANDARDS 4.3, 4.4).
  const basis = await resolveClassificationBasis(barangay, db);

  return apiSuccess<ResidentPayload>(
    // The registrar holds `org:resident:create`, and the roles that hold it
    // also hold `org:resident:update` — but the payload asks the question
    // anyway rather than assuming the matrix, because the matrix is
    // reconciled configuration and this is the surface that must not leak
    // (§21.3, ADR-0014).
    residentPayload(resident, {
      mobileNumberVisible: maySeeMobileNumber(barangay),
      classification: classifyOnBasis(resident.dateOfBirth, basis),
    }),
    { status: 201 },
  );
});
