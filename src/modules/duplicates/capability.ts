import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * The capability §42's matching is gated on (PRD §33, §36, §88; ADR-0013;
 * #92).
 *
 * Declared once rather than spelled at each call site, because the surfaces
 * this phase adds must not disagree about which flag they are: the create path
 * (#92), the edit path (#94), the dialog (#93) and the review queue (#95) all
 * read this one key.
 *
 * **It grants nothing**, which is §33's whole line and CODING_STANDARDS 1.5's.
 * The flag decides whether a municipality's registry *warns* about duplicates;
 * §21.3's permissions decide who may register a resident and who may act on a
 * candidate. The registration route checks the permission first and this
 * second, so an actor who may not register is refused identically whether the
 * flag is on or off — and switching it on hands nobody a permission they did
 * not have.
 *
 * **With it off the registration is not refused; it simply saves.** That is
 * the difference between this key and `resident_registry`: the registry being
 * absent means the endpoint does not exist, whereas detection being absent
 * means a registration takes the path it took before this ticket — validate,
 * allocate, insert, audit — and no matching runs. A capability a tenant has
 * not enabled costs them nothing and warns them about nothing.
 *
 * **Delegable** (`src/lib/feature-flags/registry.ts`), unlike
 * `resident_registry` beside it: whether the registry interrupts a clerk with
 * a possible duplicate is an operational choice about how a municipality's own
 * staff work, which is exactly §36's "selected municipality-level features".
 * Enabling it changes what that tenant's clerks see and nothing platform-wide.
 * It still defaults off (CODING_STANDARDS 5.2).
 *
 * Free of the database and of the OpenFeature SDK, so a page and a route
 * handler can both name the capability without either pulling the other's
 * dependencies in (CODING_STANDARDS 6.6).
 */
export const DUPLICATE_DETECTION_FLAG = "duplicate_detection" satisfies FeatureFlagKey;
