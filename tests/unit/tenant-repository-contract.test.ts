import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, expectTypeOf, it } from "vitest";

import { actorScoped, tenantOwned } from "@/db/tenant-scope";
import type { RequestContext } from "@/lib/auth/request-context";
import {
  isTenantRequestContext,
  type ScopedRequestContext,
  type TenantRequestContext,
} from "@/lib/auth/tenant-request-context";
import { findAuditLog, listAuditLogs } from "@/modules/audit";

/**
 * The two structural halves of ticket #28, checked where they are structural:
 * a repository function cannot be called without a tenant context, and no
 * caller of one writes a tenant predicate of its own.
 *
 * Neither needs a database — the first is a compile-time fact and the second a
 * property of the source — so both are unit tests (CODING_STANDARDS 8.1). What
 * the predicate actually *does* to real rows is the integration suite's job,
 * and `tests/integration/tenant-isolation.test.ts` proves it against the two
 * seeded municipalities.
 */

describe("a tenant-scoped repository function", () => {
  it("takes a tenant context first, and cannot be called without one (ADR-0002)", () => {
    expectTypeOf(listAuditLogs).parameter(0).toEqualTypeOf<ScopedRequestContext>();
    expectTypeOf(findAuditLog).parameter(0).toEqualTypeOf<ScopedRequestContext>();

    // @ts-expect-error — a repository call with no context is the compile
    // error ADR-0002 exists to produce.
    const withoutContext = () => listAuditLogs();

    expect(withoutContext).toBeTypeOf("function");
  });

  it("will not take a context whose tenant may be absent (CODING_STANDARDS 1.4)", () => {
    // The platform's own hostname: a resolved context with no tenant (§20.2).
    const platformContext = { municipalityId: null } as RequestContext;

    // @ts-expect-error — `municipalityId` is `string | null` on a
    // `RequestContext`, and `eq(column, null)` filters by nothing. The null
    // is dealt with once, by `requireTenant` at the route boundary.
    const withPlatformContext = () => findAuditLog(platformContext, {} as never, "id");

    expect(withPlatformContext).toBeTypeOf("function");
    expect(isTenantRequestContext(platformContext)).toBe(false);
  });

  it("narrows a resolved context, without restating its fields", () => {
    // Both are `RequestContext` with something known, not second shapes that
    // could drift from it.
    expectTypeOf<TenantRequestContext>().toExtend<RequestContext>();
    expectTypeOf<ScopedRequestContext>().toExtend<TenantRequestContext>();
    expectTypeOf<TenantRequestContext["municipalityId"]>().toEqualTypeOf<string>();
    // The absent scope, which denies (CODING_STANDARDS 1.4), is gone from the
    // type a query builder sees.
    expectTypeOf<ScopedRequestContext["scope"]>().not.toExtend<null>();
  });
});

describe("the tenant predicate", () => {
  it("cannot be built without a tenant context either", () => {
    expectTypeOf(tenantOwned).parameter(0).toEqualTypeOf<TenantRequestContext>();

    // @ts-expect-error — and a table with no `municipality_id` is not one this
    // predicate applies to.
    const withoutColumn = () => tenantOwned({} as TenantRequestContext, { id: {} });

    expect(withoutColumn).toBeTypeOf("function");
  });

  it("will not narrow by barangay without a scope that names one", () => {
    expectTypeOf(actorScoped).parameter(0).toEqualTypeOf<ScopedRequestContext>();

    // @ts-expect-error — a context whose scope may be absent cannot build a
    // scoped predicate: there is no predicate that means "no rows but also all
    // of them" (CODING_STANDARDS 1.4).
    const withMaybeScope = () => actorScoped({} as TenantRequestContext, {} as never);

    expect(withMaybeScope).toBeTypeOf("function");
  });
});

/**
 * Who is allowed to build a query at all.
 *
 * A tenant predicate can only be written where drizzle's operators are in
 * scope, so the invariant worth asserting is not "no route writes one" but
 * "the list of files that could is a list you have to add to in a reviewable
 * diff" (CODING_STANDARDS 1.2, §61). Everything outside the list calls a
 * repository, which owns the predicate and cannot omit it.
 *
 * Scanned over `src` rather than over `src/app/api`, so a server component, a
 * module or a later phase's helper is covered the day it lands.
 */
const SRC_ROOT = join(process.cwd(), "src");

/** Each entry is a decision, and each says why it is not a tenant predicate. */
const QUERY_BUILDERS: Record<string, string> = {
  "src/db/tenant-scope.ts": "the tenant predicate itself",
  "src/modules/audit/repository.ts":
    "a repository, which applies it — and the one file holding 1.2's named exception to the *barangay* half: a per-entity history is `tenantOwned` plus the entity, because its caller proved reachability first (ADR-0024, and `listEntityAuditLogs`'s docstring). The trail's two reads at large are `actorScoped`, and the tenant predicate is never a parameter to any of the three",
  "src/modules/audit/subjects.ts":
    "a repository, which applies it: what a page of §46's entries is *about* (#106). `audit_logs.entity_id` is a bare uuid with no foreign key, so naming the row it points at means one tenant-scoped query per entity type present on the page — `tenantOwned` for the tables a reader's scope does not divide, and `actorScoped` for `residents`, which it does (§22.1). The predicate is what makes an id naming another municipality's row, or one outside the reader's barangay, resolve to *no name* rather than to a stranger (§15, §79)",
  "src/modules/audit/platform-subjects.ts":
    "not a tenant predicate at all, and that is why it is a file of its own (#108). It names the subjects of the entries that belong to *no* municipality — the register's own rows, and a flag's platform-wide default — so its predicate is `isNull(municipality_id)` where `./subjects.ts`'s is `tenantOwned`, and it takes the `PlatformContext` only `platformRoute`'s §21.4 check can produce. Neither file can be handed the other's context, so neither can resolve a name through the other's predicate (§21.4, §29, §61)",
  "src/db/schema/municipality-domains.ts": "a column default, not a query",
  "src/db/schema/audit-logs.ts":
    "a partial index predicate, not a query: §46's actor filter has a branch for the entries nobody can be named for, and `audit_logs_unattributed_actor_idx` is partial on exactly that branch's `actor_id is null` — `sql` is how drizzle spells the condition (#107, and `pending-invitations.ts` below for the same shape). It names no tenant and filters no read: the `municipality_id` in that index is a *column of it*, which is the opposite of a predicate written outside `@/db/tenant-scope`",
  "src/db/schema/pending-invitations.ts":
    "a partial index predicate, not a query: the two unique indexes are conditional, and `sql` is how drizzle spells the condition (#66)",
  "src/db/schema/residents.ts":
    "an index *expression*, not a query: §51's address search is over the four address columns joined, so `residents_address_trgm_idx` is a GIN trigram index on that expression and `sql` is how drizzle spells one (#78). `residentAddressText` is exported from here rather than written in the repository for the reason the index exists — the predicate and the index have to be the same text or the planner will not use it (§83) — and it takes the columns as a parameter, so it names no tenant and cannot be a predicate",
  "src/db/seed.ts": "bootstraps the tenants, so it predates having one",
  "src/modules/audit/writer.ts":
    "an insert: it writes the tenant the context names rather than filtering by it",
  "src/modules/tenants/resolution.ts":
    "the hostname lookup that produces the tenant; it cannot filter by one",
  "src/modules/domains/repository.ts":
    "a repository: it writes and reads the hostname-to-tenant map itself, which is what a tenant predicate is later derived from (#31)",
  "src/modules/domains/tenant-repository.ts":
    "a repository, which applies it: the same hostname-to-tenant map read and written from the *tenant's* side, and the counterpart the platform repository's docblock promised (#137). Its predicate is `municipality_id = context.municipalityId` taken from the resolved `TenantRequestContext` and never a parameter — the row it inserts is what a later request's hostname will resolve *through*, so a caller able to name the tenant would be choosing whose traffic a hostname carries. It is a second file rather than four more functions in `./repository.ts` because those take a `PlatformContext` by construction, and widening one so both could call it would delete §21.4's proof for the platform caller too",
  "src/modules/domains/registration.ts":
    "not a query at all: it imports `DOMAIN_STATUS_BOOLEANS` from `@/db/schema`, which is the written agreement between `status` and the two booleans tenant resolution reads, so the row it builds cannot state a combination the migration's backfill would disagree with (#137). Every read and write it performs goes through `./tenant-repository.ts`, which owns the predicate",
  "src/modules/domains/verification.ts":
    "not a query either, for the reason `./registration.ts` above is not: its `@/db/schema` import is `DOMAIN_STATUS_BOOLEANS` alone, so the row a passing or failing check leaves behind cannot state a `status` that disagrees with the two booleans tenant resolution reads (#138). Both of its statements — the read the check starts from and the update it ends with — go through `./tenant-repository.ts`, which owns the predicate and puts `domain_type = 'CUSTOM_DOMAIN'` in it as well as the tenant: a lifecycle write that could land on a platform subdomain would clear `is_verified` on every tenant's own subdomain at once (#12's comment)",
  "src/modules/domains/activation.ts":
    "not a query either, for the reason `./verification.ts` above is not: its `@/db/schema` import is `DOMAIN_STATUS_BOOLEANS` alone, so the row a provider's answer leaves behind cannot state a `status` that disagrees with the two booleans tenant resolution reads — and this is the one write in the phase that sets `is_active`, which is half of that predicate (#139). Both of its statements go through `./tenant-repository.ts`, whose predicate carries `domain_type = 'CUSTOM_DOMAIN'` as well as the tenant: #139's ninth criterion is that no platform subdomain row is read, written or re-registered by this path, and a repository that owns the filter is how that is true of every statement rather than of the ones somebody remembered",
  "src/modules/domains/recheck-repository.ts":
    "a repository, and the one query on `municipality_domains` with **no tenant predicate at all** — which is why it is its own file rather than a function in `./tenant-repository.ts`, whose stated contract is that every function there applies one (#140). The scheduled sweep runs across every municipality at once, which is the whole point of a schedule, so there is no tenant to narrow it by; what makes that safe is that it is a *selection* and cannot change a row, and that nothing it returns is written — the run re-reads every domain it acts on through `findTenantCustomDomain` under the full tenant-and-`CUSTOM_DOMAIN` predicate. Its own predicate still carries `domain_type = 'CUSTOM_DOMAIN'` (criterion 8), and that is #12's hazard rather than a formality: a platform subdomain is `is_verified: true` with a NULL `verified_at`, so a lifecycle job that could select one is a refactor away from clearing that flag on every tenant in the deployment at once",
  "src/modules/domains/recheck.ts":
    "not a query at all, for the reason `./verification.ts` and `./activation.ts` are not: its `@/db/schema` import is `DOMAIN_STATUS_BOOLEANS` alone, so the give-up row it writes cannot state a `status` that disagrees with the two booleans tenant resolution reads — and here the agreement is the safety property itself, because both give-up statuses carry *the booleans the row already has*. Giving up is a fact about the schedule and not about the hostname, so this must not be able to move `is_verified` or `is_active`; `recordGiveUp` re-asserts both in its predicate so that it cannot. Every statement it makes goes through `./tenant-repository.ts` or `./recheck-repository.ts`, which own the predicates (#140)",
  "src/modules/domains/claimability.ts":
    "not a query either, and deliberately cannot be one: it is the pure claim verdict, and its `@/db/schema` import is the `DomainType` union alone — which of §12's two kinds the row *would* be. Naming it from the schema rather than restating the two literals is what keeps the verdict and the column from drifting apart (#137, CODING_STANDARDS 2.1, 8.1)",
  "src/modules/branding/repository.ts":
    "a repository, which applies it: the tenant's one branding row, reached by hostname and never by an id a caller sent (#39)",
  "src/modules/municipalities/repository.ts":
    "the tenant register itself: `municipalities` has no `municipality_id` to filter by, and its platform scope is enforced by the `PlatformContext` every function takes (#29)",
  "src/modules/barangays/repository.ts":
    "a repository, which applies it: the tenant's own barangays, and the tenant predicate is on its writes as well as its reads because an id is not an authorization (#57, §55, §61)",
  "src/modules/users/repository.ts":
    "the mirror's storage and its webhook ledger, plus §56's request-time reads and writes: the webhook half has no request context to take a tenant from, so it resolves the municipality from the organization id Clerk signed and then writes it rather than filtering by it (#58, §16.2, ADR-0005), while everything from `listMunicipalityUsers` down is an ordinary repository that takes the context and applies the predicate (#61, §56, §61)",
  "src/modules/users/pending-invitations.ts":
    "a repository, which applies it: the scope chosen for somebody who has no `users` row yet (#66, ADR-0017). Its request-time writes take the context and filter by it; its webhook-side reads and writes take the municipality `findMunicipalityIdByClerkOrgId` resolved from the organization id Clerk signed, for the same reason the mirror's writer does. `discardPendingInvitation` is the one function with no tenant predicate, and it is keyed by Clerk's own invitation id from a Svix-verified payload — the revocation event names an invitation and nothing a tenant is resolved from",
  "src/modules/residents/repository.ts":
    "a repository, which applies it: the registry's own rows, narrowed by the tenant *and* by the actor's barangay scope through `actorScoped`, on the reads as well as the write — a resident id is unguessable but unguessability is not an access rule (#73, §39, §61, §79). The counter it allocates a code from is tenant-owned too, and `tenantOwned` is what makes `SELECT … FOR UPDATE` reach one municipality's row and no other's",
  "src/db/schema/duplicate-candidates.ts":
    "a table definition, not a query: the `CHECK` that puts a pair in canonical order and the two composite foreign keys that tie each resident reference to the same municipality are constraints, and `sql` is how drizzle spells the first of them (#92). It filters nothing — it is what makes a cross-municipality candidate row unsatisfiable rather than merely unwritten",
  "src/modules/duplicates/repository.ts":
    "a repository, which applies it: §42's candidate rows and the similarity query behind them, narrowed by `tenantOwned` and deliberately *not* by `actorScoped` — §42 makes the barangay a signal and not a filter, so detection reaches every resident of the municipality and stops there (#92, §42, §61, §7's story 18). What the actor's barangay decides is which pairs a clerk may settle, which is a status on the written row rather than a predicate on the read. §44's queue does narrow by the actor's scope and still not through `actorScoped`: a candidate carries no `barangay_id` of its own — it is about two records that may be in two barangays — so the scope is written as a predicate over the pair's joined residents, and `pairWithinScope` is the one place it is spelled (#95, §22.1)",
  "src/modules/settings/repository.ts":
    "a repository, which applies it — and it applies a *different* predicate each way, which is the security-relevant fact about this file (#75, #76, §40, §58). `system_settings` holds a platform default row and a municipality's own value for the same key, so a tenant's applicable settings on the **read** are both, which `tenantOwnedOrGlobal` is for, exactly as it is for §29's flags. The **write** is plain `tenantOwned`: the platform default belongs to no municipality, and a municipal administrator reaching it would be configuring every tenant that inherits it",
  "src/modules/dashboard/repository.ts":
    "a repository, which applies it: §48's figures, narrowed by the tenant *and* by the actor's barangay scope before the aggregate is taken (#116, #118, §22.1, §61). The predicate is not a parameter — there is no municipality or barangay for a caller to pass — and that matters more on a count than on a list: a list discloses rows, and a reader notices when one is missing, while a count taken too wide looks exactly like a count taken correctly. The lifecycle half is the registry's own `residentsInCirculation` rather than a second spelling, so a figure and the list it links to cannot disagree about which residents exist. §48's distribution is the one query here that narrows *two* tables: `actorScopedBarangays` decides which barangays are listed, in the `where`, and `actorScoped` decides which residents join them, in the `on` — the second of those deliberately not in the `where`, because a `left join` filtered afterwards is an inner join written the long way and would drop the barangay that has registered nobody",
  "src/modules/reports/repository.ts":
    "a repository, which applies it: the aggregates §53's *advanced* reports are, narrowed by the tenant and by the actor\'s barangay scope before the aggregate is taken (#130, §22.1, §53, §61). It is a second repository beside the dashboard\'s rather than four more functions inside it, and the reason is what each file owns: §48\'s figures have pinned plans (#118) and a fixed window stated on the widget, and a report\'s window and grouping are a *reader\'s* parameters — pushing them down would make the dashboard\'s aggregates parameterised by a report\'s query string, which is the objection `orderedReportRows` already makes about `sort`. What is shared is the *window type* and `residentDayRange`, so a report and a widget read the two days identically. Neither the municipality nor the barangay is a parameter to anything here, and the lifecycle half is the registry\'s own `residentsInCirculation` rather than a second spelling. Its two data-quality predicates are built from the pure rules in `./suspect-date-of-birth.ts` and `./incomplete-address.ts` rather than from literals written in SQL, which is what keeps the rule a reader is told and the rule the database applies one rule",
  "src/modules/feature-flags/repository.ts":
    "a repository, which applies it: a tenant's applicable flags are its own overrides plus the platform-wide defaults it inherits, which `tenantOwnedOrGlobal` is for (#48, §29)",
};

const QUERY_BUILDING_IMPORTS = ["drizzle-orm", "@/db/schema", "@/db/tenant-scope"];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [path] : [];
  });
}

const unlistedFiles = sourceFiles(SRC_ROOT)
  .map((file) => relative(process.cwd(), file))
  .filter((file) => !(file in QUERY_BUILDERS));

describe("no caller of a repository writes its own tenant predicate", () => {
  it("finds the files to check, so an empty glob cannot pass this file", () => {
    expect(unlistedFiles.length).toBeGreaterThan(0);
  });

  it("keeps the list of files that may build one honest", () => {
    // A listed file that stopped building queries should leave the list.
    for (const file of Object.keys(QUERY_BUILDERS)) {
      const source = readFileSync(join(process.cwd(), file), "utf8");

      expect(
        QUERY_BUILDING_IMPORTS.some((specifier) => source.includes(`from "${specifier}"`)),
      ).toBe(true);
    }
  });

  it.each(unlistedFiles)("%s builds no query of its own", (file) => {
    const source = readFileSync(join(process.cwd(), file), "utf8");

    for (const specifier of QUERY_BUILDING_IMPORTS) {
      expect(source).not.toContain(`from "${specifier}"`);
    }
  });
});
