import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * The capability the whole registry is gated on (PRD §33, §88; ADR-0013).
 *
 * Declared once here rather than spelled at each call site, because six
 * surfaces are gated on it and must not disagree: `POST /api/residents`,
 * `GET /api/residents/[id]` and `PATCH /api/residents/[id]` refuse without
 * it, and `/residents/new`, `/residents/[id]` and `/residents/[id]/edit`
 * answer 404 without it. A municipality that does not have the module has no
 * endpoint and no page, which is what "absent rather than disabled" means —
 * nothing greyed out and no markup for a capability the tenant does not
 * have.
 *
 * It grants nothing. §33 and CODING_STANDARDS 1.5 draw the line the gate sits
 * on: the flag decides whether the capability exists for a municipality, and
 * §21.3's permissions decide whether this user may invoke it. Switching
 * `resident_registry` on leaves every refusal above it exactly as it was —
 * which is why the route handlers call `requirePermission` first and the gate
 * second, in §33's own order.
 *
 * §88 makes this flag not delegable (`src/lib/feature-flags/registry.ts`): the
 * registry is the platform's primary function, so a municipal administrator
 * switching it off would take it away from their own staff. It still defaults
 * off (CODING_STANDARDS 5.2), so exercising any of this against a tenant means
 * a super administrator turning it on through §36's administration first.
 *
 * Free of the database and of the OpenFeature SDK, so a page and a route
 * handler can both name the capability without either pulling the other's
 * dependencies in (CODING_STANDARDS 6.6).
 */
export const RESIDENT_REGISTRY_FLAG = "resident_registry" satisfies FeatureFlagKey;
