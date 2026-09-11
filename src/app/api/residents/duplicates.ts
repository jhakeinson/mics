import { db } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import {
  duplicateScoringConfiguration,
  resolveDuplicateScoring,
  DUPLICATE_DETECTION_FLAG,
} from "@/modules/duplicates";
import { duplicateConfirmation } from "@/modules/duplicates/contract";
import { availableFeature } from "@/modules/feature-flags";
import type { ResidentDuplicateDetection } from "@/modules/residents";

/**
 * What §42's matching needs established before a resident write opens its
 * transaction — once, for both of the writes that run it (PRD §33, §42, §45;
 * ADR-0013; #92, #94).
 *
 * The registration and the correction ask exactly the same three questions in
 * exactly the same order, and #94's instruction was to refactor rather than to
 * copy: whether the tenant has the capability, what this municipality's weights
 * and cutoff are, and which candidates the clerk says they have already seen.
 * Two copies would be two places the gate, the configuration and the
 * confirmation could drift — and the first drift anybody would notice is a
 * correction scored against different weights from the registration that filed
 * the record.
 *
 * **After the permission and the scope, never before.** Every caller has
 * already been through `requireResidentRegistrar` or `requireResidentEditor`,
 * which is §33's order and ADR-0013's (CODING_STANDARDS 1.5): an actor who may
 * not write is refused identically whether `duplicate_detection` is on or off,
 * and switching it on grants nobody anything. The type demands only a tenant
 * because that is all it reads; the ordering is the handler's and is stated
 * there.
 *
 * **`availableFeature` rather than `requireFeature`**, because a tenant without
 * the capability is not refused: the write saves exactly as it did before #92
 * and no matching runs. `null` is the whole of "this municipality does not warn
 * about duplicates", and both module functions take it as such.
 *
 * **Outside the transaction**, which is why it is here rather than in the
 * modules. Both are settings reads on the pooled `db` — a read opens no
 * transaction (CODING_STANDARDS 4.3) — and evaluating them inside would hold a
 * registration's resident-code counter lock, or a correction's row lock, over
 * queries that have nothing to do with either.
 *
 * **It is not gated on what the patch touches**, and #94 pays a settings read
 * on every correction for it — including one that goes on to a `404` or to
 * §47's `409`. The alternative is a second, weaker copy of
 * `patchMovesDetectionSignals` here, answered from the patch alone because the
 * stored record is not read until the transaction opens; the two would then be
 * the gate on the query and the gate on the matching, and the first time they
 * disagreed an edit would run detection against a configuration it had decided
 * not to resolve. One indexed read on a mutation that already takes a row lock,
 * an update, a read-back and an audit row is the cheaper mistake, and a
 * municipality without the capability still pays nothing at all.
 *
 * **One settings read for the whole detection run** (#98). §42's cutoff and its
 * eleven weights are resolved once, here, and handed down — the scorer takes
 * them as an argument and reads no setting itself, so however many candidates
 * the trigram query returns they are all scored against one configuration and
 * cost one query between them. Resolving per candidate would also make the
 * comparison meaningless: `detectDuplicates` sorts by score, which only orders
 * candidates measured the same way. A municipality without the capability pays
 * for none of it.
 *
 * The body is the **already-read** JSON rather than the request, because both
 * handlers parse §39's details out of the same object with a second schema that
 * owns disjoint keys. Each strips what it does not name, so neither can be used
 * to smuggle the other's fields, and a request body can only be read once.
 */
export async function residentDuplicateDetection(
  context: TenantRequestContext,
  body: unknown,
): Promise<ResidentDuplicateDetection | null> {
  // Parsed first and unconditionally, so a malformed confirmation is refused
  // for every tenant rather than only for the ones that would have read it: a
  // body that parses in one municipality and not in its neighbour is a boundary
  // that depends on a feature flag, which is not what §33's gate is for
  // (CODING_STANDARDS 2.4). It costs nothing — the schema defaults the field —
  // and it is what keeps the capability from changing the contract.
  const { acknowledgedDuplicates } = duplicateConfirmation.parse(body);
  const capability = await availableFeature(context, DUPLICATE_DETECTION_FLAG);

  if (capability === null) {
    return null;
  }

  return {
    configuration: duplicateScoringConfiguration(
      await resolveDuplicateScoring(context, db),
    ),
    acknowledged: acknowledgedDuplicates,
  };
}
