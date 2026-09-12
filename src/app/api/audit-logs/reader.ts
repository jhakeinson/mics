import { availableFeature } from "@/modules/feature-flags";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

import { AUDIT_LINK_CAPABILITIES, type AuditReader } from "./subject";

/**
 * Everything §46's serialisation needs to know about the request, resolved
 * once (ticket 106).
 *
 * The grants are already on the context; the capabilities are not, and reading
 * them is an `await`. That is the whole reason this exists: a link's §33
 * question — *is that page there, for this reader* — would otherwise be asked
 * inside the `map` that serialises a page, once per entry, for an answer that
 * is the same for all of them.
 *
 * **The answer is the reader's and not the municipality's**, and the
 * difference matters to anyone tempted to cache it. §27's role targeting is
 * part of the evaluation (`resolveFeatureFlag`), so a flag targeted at some
 * roles is enabled for one member of a municipality and not for another. An
 * `AuditReader` is therefore built per request, from the request's own
 * context, and must never be hoisted to something keyed by the tenant —
 * which would hand a link to a role the capability is not targeted at.
 *
 * It asks about `AUDIT_LINK_CAPABILITIES` and nothing wider, which is derived
 * from the link map rather than listed here: a capability nothing links
 * through is a flag evaluation nobody needs, and §32's rule is that a surface
 * is served the evaluated values it uses and no others.
 *
 * `availableFeature` rather than `requireFeature`: a missing capability is an
 * answer here, not a refusal. The trail itself is ungated (#102, ADR-0023) and
 * nothing below decides whether the reader may read it — only where they may
 * go from it.
 */
export async function auditReader(context: TenantRequestContext): Promise<AuditReader> {
  const available = await Promise.all(
    AUDIT_LINK_CAPABILITIES.map(async (key) =>
      (await availableFeature(context, key)) === null ? null : key,
    ),
  );

  return {
    context,
    capabilities: new Set(available.filter((key): key is FeatureFlagKey => key !== null)),
  };
}
