import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * The capability §48's dashboard is gated on (PRD §29, §33, §48, §88;
 * ADR-0013; #116).
 *
 * **`dashboard`, and deliberately not `new_dashboard`.** The registry declares
 * that key to mean a *redesign*, and §29 leans on it as the worked example of a
 * platform-driven controlled release. This is the municipality's first
 * dashboard rather than a second one, so reusing the key would quietly
 * redefine that example and leave nothing to name the redesign when there is
 * one. `src/lib/feature-flags/registry.ts` is where both are declared and where
 * the split is argued.
 *
 * Platform controlled and off everywhere until the platform switches a
 * municipality on (CODING_STANDARDS 5.2), which is what makes the surface
 * *absent* rather than empty: a municipality the rollout has not reached has no
 * dashboard page and no widget endpoints, and nothing greyed out to explain
 * that (§63).
 *
 * It grants nothing (§33, CODING_STANDARDS 1.5). With it on, every widget
 * endpoint still requires `org:report:read` —
 * `src/app/api/dashboard/authorize.ts` — and that refusal is the proof.
 *
 * Declared here rather than at its call sites, and free of the database and of
 * the OpenFeature SDK, for the reason `src/modules/reports/capability.ts`
 * gives: the page, the route handlers and the Playwright harness must not
 * disagree about which key they mean, and the harness cannot pull `pg` in to
 * find out (CODING_STANDARDS 6.6).
 */
export const DASHBOARD_FLAG = "dashboard" satisfies FeatureFlagKey;
