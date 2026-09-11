import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { listBarangays } from "@/modules/barangays";
import {
  duplicateScoringConfiguration,
  resolveDuplicateScoring,
  DUPLICATE_DETECTION_FLAG,
} from "@/modules/duplicates";
import { duplicateConfirmation } from "@/modules/duplicates/contract";
import { settlesDuplicate } from "@/modules/duplicates/decision";
import { availableFeature } from "@/modules/feature-flags";
import {
  listResidents,
  registerResident,
  resolveClassificationBasis,
} from "@/modules/residents";
import { classifyOnBasis } from "@/modules/residents/classification";
import { registerResidentInput } from "@/modules/residents/contract";
import { residentListQuery } from "@/modules/residents/list-contract";

import {
  mayReadResidentIn,
  maySeeMobileNumber,
  requireResidentReader,
  requireResidentRegistrar,
} from "./authorize";
import {
  possibleDuplicatePayload,
  residentListItemPayload,
  residentPayload,
  type ResidentListPayload,
  type ResidentRegistrationPayload,
} from "./payload";

/**
 * One page of the municipality's registry (PRD §50, §50.1, §51, §52, §82;
 * #77, #78, #79).
 *
 * There is no municipality anywhere in this request. The repository applies
 * the tenant predicate *and* the actor's scope itself from the resolved
 * context (§61, CODING_STANDARDS 1.1, 1.2), and `residentListQuery` has no
 * field naming a municipality — zod strips what it does not name, so a
 * `municipalityId` a caller appends to the query string takes no part in the
 * answer (§14, §80). A resident of another municipality cannot appear however
 * the request is shaped.
 *
 * Since #79 the query string *can* name a barangay, and it is §52's filter
 * rather than §22.1's scope. The distinction is the repository's to keep and
 * it keeps it structurally: the actor's scope is applied first and a filter is
 * a further `where` condition, so a barangay employee's page is their own
 * barangay's residents whatever the address says — and an id belonging to
 * another municipality's barangay matches nothing, because the tenant
 * predicate came first.
 *
 * The window, the order and the row set are all the query's work
 * (CODING_STANDARDS 4.7). Nothing here reads a municipality's residents and
 * slices them: at §82's scale that is slow, and it hands the process rows the
 * caller may not be entitled to hold. **§51's search is the same rule.** The
 * term is one parameter of the same contract, and `listResidents` classifies
 * it and reaches a column with it — so this handler gained no code for the
 * search, which is what "searching happens in the query" means in practice.
 * The one part of it that is authorization rather than matching, whether a
 * term that looks like a phone number reaches `normalized_phone`, is applied
 * in the repository from the same context this handler resolved, beside §82's
 * page-size ceiling and for the same reason (§21.3; see
 * `RESIDENT_CONTACT_PERMISSION`).
 *
 * The parse cannot fail. Every field of the contract carries its own fallback,
 * so a hand-edited or malformed parameter yields the first page rather than a
 * 422 — which is also what lets the page render sort links against the same
 * schema without an error boundary for the address.
 *
 * **§52's filters are the same rule again** (#79). Every one of them is a
 * parameter of the same contract and a `where` condition in the repository, so
 * this handler gained no predicate of its own — and none of them can widen the
 * row set, because `actorScoped` applies the tenant and the actor's barangay
 * before them. In particular the barangay *filter* is not a barangay *scope*:
 * a barangay actor's rows stay their barangay's whatever they put in the query
 * string, which the repository decides and this handler does not ask about
 * (§52, §61).
 *
 * **One classification basis for the whole page**, resolved here and applied
 * through the pure `classifyOnBasis` — so the page costs one settings read
 * however many rows it holds, and every age on it is an age on the same day
 * (ADR-0020, #75; `residentListItemPayload` is the shape that enforces it).
 *
 * It is resolved **before** the page rather than beside it, which is #79's one
 * cost: §52's age group is translated into a range of dates of birth from
 * these thresholds, so the query cannot be built until they are known. One
 * bounded settings read now precedes the page instead of running with it, and
 * the reason to pay it rather than resolve a second basis in the repository is
 * that the filter and the classification on screen must be the same
 * arithmetic against the same day — a page whose senior citizen filter
 * disagreed with its senior citizen column is the defect ADR-0020 is about.
 *
 * The thresholds are still not folded into the residents query: they are a
 * bounded pair of settings rows and the residents are tenant data narrowed by
 * the actor's scope, and joining them would put the tenant's configuration
 * inside a query whose predicate exists to keep rows apart.
 *
 * The barangay roster runs concurrently with the page and only for a
 * municipality-wide reader, because it is only they who are offered §52's
 * barangay selector; see `ResidentListPayload.barangays` for why the registry
 * answers this rather than the screen reading §55's roster route.
 *
 * The pooled `db`: a read opens no transaction (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireResidentReader(context);

  const query = residentListQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const basis = await resolveClassificationBasis(scoped, db);
  const [page, filterBarangays] = await Promise.all([
    listResidents(scoped, db, query, basis),
    // Nothing at all for a barangay actor: they are offered no selector, and
    // the roster is the selector's options rather than a fact about the page.
    scoped.scope.kind === "MUNICIPALITY" ? listBarangays(scoped, db) : [],
  ]);

  return apiSuccess<ResidentListPayload>({
    residents: page.residents.map((row) =>
      residentListItemPayload(row, {
        classification: classifyOnBasis(row.dateOfBirth, basis),
      }),
    ),
    total: page.total,
    // The repository's window and not the request's; see `ResidentListPayload`.
    limit: page.limit,
    offset: page.offset,
    barangays: filterBarangays.map((barangay) => ({
      id: barangay.id,
      name: barangay.name,
    })),
  });
});

/**
 * Registering a resident (PRD §38, §42, §45, §62) — the registry's first
 * write, through the same pipeline every other tenant surface uses
 * (ADR-0001).
 *
 * There is no municipality and no barangay anywhere in this request: not in
 * the path, not in the query string, and not in the body, whose contract has
 * no field for either. The row's municipality is the hostname-resolved tenant
 * and its barangay is the actor's own scope, both written by the repository
 * from the resolved context (§14, §22.1, §61, CODING_STANDARDS 1.1, 1.2). A
 * clerk cannot file a record against another unit however the request is
 * shaped, because there is nothing in it that names one (§80).
 *
 * **§42's matching is a capability and is gated after the permission**, which
 * is §33's order and ADR-0013's (CODING_STANDARDS 1.5).
 * `requireResidentRegistrar` has already refused an actor without
 * `org:resident:create`, without a barangay scope, or in a municipality
 * without `resident_registry` — so an actor who may not register is refused
 * identically whether `duplicate_detection` is on or off, and switching it on
 * grants nobody anything. `availableFeature` rather than `requireFeature`,
 * because a tenant without the capability is not refused: the registration
 * saves exactly as it did before #92 and no matching runs. A tenant that
 * *has* it and whose matching then fails is a different case and is refused —
 * `detectDuplicates` throws, the transaction rolls back with nothing written,
 * and `apiRoute` answers §85's generic `INTERNAL_ERROR` (#92b).
 *
 * **Detection needs no permission of its own on this path.** The warning is
 * part of the registration the actor already holds `org:resident:create` for,
 * and §21.3 gives every role that holds it `org:duplicate:read` as well —
 * `tests/unit/duplicate-authorization.test.ts` pins that pairing, so a matrix
 * change that broke it fails there rather than quietly showing a clerk records
 * they may not read.
 *
 * **The body is parsed twice, by two schemas that own disjoint keys.** §39's
 * details go through `registerResidentInput`, which #74's edit shares and
 * which must not grow a field about duplicates; the confirmation goes through
 * `duplicateConfirmation`, which #93's dialog sends and which belongs to the
 * duplicates module. Each strips what it does not name, so neither can be used
 * to smuggle the other's fields.
 *
 * `201` when a resident was created and `200` when the answer is a list of
 * candidates: both are successes, and `ResidentRegistrationPayload` is where
 * that is argued. `transactionalDb()` rather than the pooled client either
 * way, because detection, the code allocation, the row, its audit row and the
 * candidate rows share one transaction, which the `neon-http` driver cannot
 * open (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(async (context, request) => {
  const barangay = await requireResidentRegistrar(context);

  // Parsed before the transaction opens, so a malformed body is refused with
  // nothing written, no code spent and nothing to roll back
  // (CODING_STANDARDS 2.4). A field-level refusal reaches the form as a
  // message against the offending input, with everything else still typed
  // (§85).
  const body = await readJsonBody(request);
  const input = registerResidentInput.parse(body);
  const { acknowledgedDuplicates } = duplicateConfirmation.parse(body);

  // Outside the transaction: it is a settings read, and evaluating it inside
  // would hold the resident code counter's write lock over a query that has
  // nothing to do with allocating a code.
  //
  // `null` is the whole of "this municipality does not warn about duplicates",
  // and `registerResident` takes it as such.
  const capability = await availableFeature(barangay, DUPLICATE_DETECTION_FLAG);

  // **One settings read for the whole detection run** (#98). §42's cutoff and
  // its eleven weights are resolved once, here, and handed down — the scorer
  // takes them as an argument and reads no setting itself, so however many
  // candidates the trigram query returns, they are all scored against one
  // configuration and cost one query between them. Resolving per candidate
  // would also make the comparison meaningless: `detectDuplicates` sorts by
  // score, which only orders candidates measured the same way.
  //
  // Only when the capability is there: a municipality that does not warn about
  // duplicates pays nothing for the rows, exactly as it did before this
  // ticket. The pooled `db` and not the transactional client, for the reason
  // above — this is a read (CODING_STANDARDS 4.3).
  const scoring =
    capability === null
      ? null
      : duplicateScoringConfiguration(await resolveDuplicateScoring(barangay, db));

  const registration = await registerResident(
    barangay,
    transactionalDb(),
    input,
    scoring === null
      ? null
      : {
          configuration: scoring,
          acknowledged: acknowledgedDuplicates,
        },
  );

  if (registration.outcome === "DUPLICATES_FOUND") {
    // Nothing was written, so there is nothing to invalidate: ADR-0004's
    // cached reads still describe the rows that are actually there.
    return apiSuccess<ResidentRegistrationPayload>({
      outcome: "DUPLICATES_FOUND",
      // §43's dialog is answered here rather than left to work either question
      // out in the browser: whether this clerk may open that record is §21.3's
      // and §22.1's, and whether proceeding settles the pair is the same
      // predicate `recordDuplicateDecisions` writes the row from. Both are
      // argued at `PossibleDuplicatePayload` (#93).
      candidates: registration.candidates.map((candidate) =>
        possibleDuplicatePayload(candidate, {
          readable: mayReadResidentIn(barangay, candidate.resident.barangayId),
          settledByProceeding: settlesDuplicate(
            barangay.scope.barangayId,
            candidate.resident.barangayId,
          ),
        }),
      ),
    });
  }

  const resident = registration.resident;

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. The `residents` section plus
  // the tenant-wide tag ADR-0004 always flushes, because a registration
  // changes the barangay's roster, the municipality's counts and its duplicate
  // candidates.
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

  return apiSuccess<ResidentRegistrationPayload>(
    {
      outcome: "REGISTERED",
      // The registrar holds `org:resident:create`, and the roles that hold it
      // also hold `org:resident:update` — but the payload asks the question
      // anyway rather than assuming the matrix, because the matrix is
      // reconciled configuration and this is the surface that must not leak
      // (§21.3, ADR-0014).
      resident: residentPayload(resident, {
        mobileNumberVisible: maySeeMobileNumber(barangay),
        classification: classifyOnBasis(resident.dateOfBirth, basis),
      }),
    },
    { status: 201 },
  );
});
