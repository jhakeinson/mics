import { z } from "zod";

import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * The capability §53's reports are gated on, and the parameters it runs with
 * (PRD §28, §53, §88; ADR-0013, ADR-0023).
 *
 * Of §88's five keys `advanced_reports` is the one whose subject §53's reports
 * are — "recently registered residents" and "recently modified residents" are
 * reporting depth over the municipality's own history — and it is the
 * registry's `delegable: true`, so §36's administration can switch it on for
 * one municipality and leave it off for the next.
 *
 * **It gates `/reports` and its recent-activity panel, and nothing else.**
 * Phase 4 shipped no module of its own, so #54 proved the flag seam on the one
 * capability that existed end to end and this key gated `GET /api/audit-logs`
 * as well. #102 took that gate off (ADR-0023): §46's trail is accountability
 * rather than an optional depth of reporting, and a key whose safe default is
 * `false` meant a municipality could not read its own change history until
 * somebody bought reporting. The route-handler half of #54's proof moved to a
 * capability that is still gated end to end — the duplicate queue's
 * `duplicate_detection` — and the page-level "absent rather than broken"
 * demonstration stayed here, which is where it was always going to live once
 * Phase 10 builds the reports proper. They gate on this same constant. The
 * gate does not move again.
 *
 * Declared here rather than at its call sites because the surface and its
 * browser spec must not disagree about which key they mean, and free of the
 * database and of the OpenFeature SDK: the config contract is what the
 * browser's evaluated `limit` is derived from, and this file is the one both
 * the page and the Playwright harness read (CODING_STANDARDS 6.6, 2.4).
 */
export const ADVANCED_REPORTS_FLAG = "advanced_reports" satisfies FeatureFlagKey;

/**
 * How many recent events the surface shows when the flag's `config` says
 * nothing. Small: the panel is a summary, and the trail's own paginated view
 * is the place to read it properly (§46, §50.1).
 */
export const DEFAULT_RECENT_ACTIVITY_LIMIT = 5;

/**
 * The ceiling a municipality's configuration may raise the panel to. §28's
 * `config` is written by a super administrator through §36's API, which makes
 * it trusted input in the sense CODING_STANDARDS 2.4 means — but a summary
 * panel that rendered a thousand rows because a digit was mistyped is still
 * this surface's problem, and the ceiling is a property of the panel rather
 * than of whoever wrote the row.
 */
export const MAX_RECENT_ACTIVITY_LIMIT = 25;

/**
 * §28's parameters for this capability, as this feature — the only thing that
 * can say what a valid configuration is — defines them
 * (CODING_STANDARDS 2.4).
 *
 * The accessor hands back `config` as `unknown` and unparsed, deliberately, so
 * the parsing happens here. Partial and permissive about unknown keys: a row
 * written by a later release may carry parameters this one does not know, and
 * refusing the whole configuration over one of them would take a working
 * capability away from a tenant.
 */
const recentActivityConfig = z.object({
  recentActivityLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RECENT_ACTIVITY_LIMIT)
    .optional(),
});

/**
 * How many events this tenant's panel shows, from whatever §28's `config`
 * turned out to be.
 *
 * A sentinel and never a throw (CODING_STANDARDS 2.1): the column is JSONB, a
 * value in it may have been written by an earlier release or by hand, and the
 * safe reading of one this code does not understand is the platform's own
 * default — a capability that is on stays usable rather than failing on a
 * parameter nobody has looked at since it was written.
 */
export function recentActivityLimit(config: unknown): number {
  const parsed = recentActivityConfig.safeParse(config);

  return parsed.success
    ? (parsed.data.recentActivityLimit ?? DEFAULT_RECENT_ACTIVITY_LIMIT)
    : DEFAULT_RECENT_ACTIVITY_LIMIT;
}
