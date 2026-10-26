# §89 item-by-item readiness ledger — #13

**Release status: CODE & LOCAL QA VERIFIED; HOSTED PRODUCTION CUTOVER PENDING.**
Every one of §89's 61 bullets is listed below verbatim alongside the #13
hardening gates. All automated gates (`pnpm lint`, `pnpm typecheck`,
`pnpm test:unit` [159 files / 4,242 tests], `pnpm test:integration` [68 files /
2,170 tests], `pnpm test:scale` [5 files / 87 tests], `pnpm test:scale:production`
[6 tests at 450,000 residents], `pnpm test:e2e:preflight` [22 checks],
`pnpm build`, and `pnpm test:e2e` against `next start` [62 passed, 0 failed,
0 skipped]) and the PG16 local scratch recovery rehearsal (`mics_recovery_phase12`,
exit 0) were executed and verified in this session on 2026-10-27.

Rows marked `Verified (local/dev); pending hosted prod` are proven in the
assembled codebase and against the live Clerk development instance, but still
require the operator's production cutover steps in the
[deployment checklist](<runbooks/production-deployment.md>). Do not replace
missing hosted evidence with unit mocks, and do not mark hosted cutover complete
until Neon CLI reauthentication (`neon auth`) and production environment
provisioning are executed.

## Authentication (10)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Clerk authentication works. | [Session resolution](<../tests/integration/session-resolution.test.ts>) (25 passed), live Clerk dev sign-in across 62/62 E2E tests | Verified (local/dev) |
| Users are mapped to application users. | [Membership webhook](<../tests/integration/clerk-membership-webhook.test.ts>) (46 passed), live E2E invitation + mirror check | Verified (local/dev); pending hosted prod |
| Roles are enforced. | [Authorization matrix](<../tests/integration/authorization-matrix.test.ts>) (466 passed across 75 route methods), Clerk role reconciliation | Verified (local/dev); pending hosted prod |
| One Clerk Organization exists per municipality. | [Provisioning](<../tests/integration/municipality-provisioning.test.ts>) (21 passed), `db:link:org` + `e2e-preflight` | Verified (local/dev); pending hosted prod |
| The active organization is reconciled against the hostname. | [Session resolution](<../tests/integration/session-resolution.test.ts>), forged/stale organization denial in [authorization matrix](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Membership webhooks keep the `users` mirror current. | [Membership webhook](<../tests/integration/clerk-membership-webhook.test.ts>), live Svix relay delivery in `user-invitation.spec.ts` | Verified (local/dev); pending hosted prod |
| Organization invitations provision users end to end. | [Invitation E2E](<../tests/e2e/user-invitation.spec.ts>) (passed against `next start`, 0 skipped) | Verified (local/dev); pending hosted prod |
| Barangay scope is assignable and enforced. | [User administration](<../tests/integration/user-administration.test.ts>) (50 passed), null assignment denial in [grid](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| `super_admin` operates across tenants without an organization. | [Platform scope](<../tests/integration/platform-scope.test.ts>) (13 passed), [authorization matrix](<../tests/integration/authorization-matrix.test.ts>) + live E2E | Verified (local/dev); pending hosted prod |
| MICS `status` revokes access ahead of token refresh. | [Session resolution](<../tests/integration/session-resolution.test.ts>), INACTIVE actor under still-valid token across all 75 methods in [grid](<../tests/integration/authorization-matrix.test.ts>) | Verified |

## Multi-Tenancy (5)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Multiple municipalities can coexist. | [Tenant isolation](<../tests/integration/tenant-isolation.test.ts>) (30 passed), 300k+150k two-tenant scale & 62/62 E2E | Verified |
| Each municipality has isolated data. | [Tenant isolation](<../tests/integration/tenant-isolation.test.ts>), assembled cross-tenant attack suite in [grid](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Tenant is resolved from hostname. | [Tenant resolution](<../tests/integration/tenant-resolution.test.ts>) (23 passed), [proxy attacks](<../tests/unit/proxy.test.ts>) (15 passed) | Verified |
| Local `.localhost` tenant domains work. | [Tenant resolution E2E](<../tests/e2e/tenant-resolution.spec.ts>) (4 passed on `next start`) | Verified |
| Cross-tenant access is blocked. | [Authorization grid](<../tests/integration/authorization-matrix.test.ts>) (466 passed), URL/query/body/id/API/header attacks and byte-identical 404s | Verified |

## Branding (9)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Municipality name is dynamic. | [Branded chrome E2E](<../tests/e2e/branded-chrome.spec.ts>) (13 passed on `next start`) | Verified |
| Logo is dynamic. | [Branding assets](<../tests/integration/branding-asset-route.test.ts>) (24 passed), [branding E2E](<../tests/e2e/tenant-branding.spec.ts>) | Verified |
| Colors are dynamic. | [Design tokens E2E](<../tests/e2e/design-tokens.spec.ts>) (2 passed), [branding E2E](<../tests/e2e/tenant-branding.spec.ts>) (7 passed) | Verified |
| Application name is dynamic. | [Branded chrome E2E](<../tests/e2e/branded-chrome.spec.ts>) | Verified |
| Branding changes do not require code changes. | [Branding route](<../tests/integration/branding-route.test.ts>) (22 passed), [branding E2E](<../tests/e2e/tenant-branding.spec.ts>) | Verified |
| Tenant colours drive the shadcn design tokens. | [Design tokens E2E](<../tests/e2e/design-tokens.spec.ts>), [tokens](<../tests/unit/design-tokens.test.ts>) (48 passed) | Verified |
| Token values are validated before reaching a stylesheet. | [Colour parser](<../tests/unit/branding-colour.test.ts>) (60 passed), [security inputs](<../tests/unit/security-inputs.test.ts>) (512 hostile strings) | Verified |
| Foreground colours stay readable against tenant-chosen backgrounds. | [Branding theme](<../tests/unit/branding-theme.test.ts>) (11 passed), [design tokens E2E](<../tests/e2e/design-tokens.spec.ts>) | Verified |
| No default-theme flash before tenant branding applies. | [SSR layout theme](<../tests/unit/layout-theme.test.ts>) (4 passed), [tenant-branding E2E](<../tests/e2e/tenant-branding.spec.ts>) (HTML before scripts & hydration-blocked checks passed) | Verified |

## Domains (5)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Platform subdomain works. | [Subdomain assignment](<../tests/integration/subdomain-assignment.test.ts>) (21 passed), E2E subdomain specs | Verified (local/dev); pending hosted DNS/TLS |
| Wildcard tenant subdomains work. | [Tenant resolution E2E](<../tests/e2e/tenant-resolution.spec.ts>), real wildcard DNS/TLS required in prod | Verified (local/dev); pending hosted DNS/TLS |
| Domain records exist in the database. | [Domain registration](<../tests/integration/domain-registration.test.ts>) (41 passed), [domain settings E2E](<../tests/e2e/domain-settings.spec.ts>) | Verified |
| Custom domains can be associated with tenants. | [Custom-domain E2E](<../tests/e2e/custom-domain.spec.ts>) (4 passed), [domain-settings E2E](<../tests/e2e/domain-settings.spec.ts>) (3 passed) | Verified (local/dev); #143 re-registration limitation |
| Domain verification architecture is defined. | [Verification](<../tests/integration/domain-verification.test.ts>) (34 passed), [recheck](<../tests/integration/domain-recheck.test.ts>) (41 passed), [runbook](<runbooks/scheduled-domain-rechecks.md>) | Verified; pending Pro cron in prod |

## Feature Flags (9)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| OpenFeature is integrated. | [Provider](<../tests/unit/feature-flag-provider.test.ts>) (16 passed), [flags integration](<../tests/integration/feature-flags.test.ts>) (16 passed) | Verified |
| Custom MICS provider works. | [Provider](<../tests/unit/feature-flag-provider.test.ts>), [resolution](<../tests/unit/feature-flag-resolution.test.ts>) (21 passed) | Verified |
| Flags can be stored in Neon. | [Flags storage](<../tests/integration/feature-flags.test.ts>), [administration](<../tests/integration/feature-flag-administration.test.ts>) (29 passed) | Verified |
| Municipality-specific overrides work. | [Flag administration](<../tests/integration/feature-flag-administration.test.ts>), [delegated administration](<../tests/integration/delegated-feature-flag-administration.test.ts>) (22 passed) | Verified |
| Role-aware evaluation works where required. | [Evaluation context](<../tests/unit/feature-flag-evaluation-context.test.ts>) (11 passed), [gating](<../tests/integration/feature-flag-gating.test.ts>) (12 passed) | Verified |
| Feature evaluation is cached. | [Flag cache](<../tests/unit/feature-flag-cache.test.ts>) (16 passed), 450k concurrent load proof (90% / 99% / 99.6% hit rates, 2 store SQL queries) | Verified |
| Feature-flag changes are audited. | [Flag administration](<../tests/integration/feature-flag-administration.test.ts>), [delegated administration](<../tests/integration/delegated-feature-flag-administration.test.ts>) | Verified |
| Feature flags do not replace authorization. | [Gating](<../tests/integration/feature-flag-gating.test.ts>), [gating E2E](<../tests/e2e/feature-flag-gating.spec.ts>) + [authorization matrix](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Feature-flag failure has defined safe behavior. | [Degradation](<../tests/integration/feature-flag-degradation.test.ts>) (4 passed), [observability](<../tests/unit/feature-flag-observability.test.ts>) (18 passed) | Verified |

## Resident Registry (6)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Barangays can register residents. | [Registration](<../tests/integration/resident-registration.test.ts>) (30 passed), [E2E](<../tests/e2e/resident-registration.spec.ts>) (4 passed) | Verified |
| Residents can be edited. | [Edit](<../tests/integration/resident-edit.test.ts>) (43 passed), [history E2E](<../tests/e2e/resident-history.spec.ts>) | Verified |
| Residents can be archived. | [Archival](<../tests/integration/resident-archival.test.ts>) (30 passed), [authorization matrix](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Authorized users can restore residents. | [Archival/restore](<../tests/integration/resident-archival.test.ts>), [authorization matrix](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Search/filtering works. | [Search](<../tests/integration/resident-search.test.ts>) (31 passed), [list](<../tests/integration/resident-list.test.ts>) (40 passed), [450k scale proof](<../tests/scale/production-scale.test.ts>) | Verified |
| Age classification works. | [Classification](<../tests/integration/resident-classification.test.ts>) (14 passed), [thresholds](<../tests/integration/classification-thresholds.test.ts>) (26 passed) | Verified |

## Duplicate Detection (4)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Exact matching works. | [Detection](<../tests/integration/duplicate-detection.test.ts>) (23 passed), [scoring](<../tests/unit/duplicate-scoring.test.ts>) (32 passed) | Verified |
| Normalization works. | [Normalization](<../tests/unit/resident-normalization.test.ts>) (14 passed) | Verified |
| Potential duplicates can be reviewed. | [Review queue](<../tests/integration/duplicate-review-queue.test.ts>) (23 passed), [dialog E2E](<../tests/e2e/duplicate-dialog.spec.ts>) (2 passed) | Verified |
| Duplicate decisions are audited. | [Merge](<../tests/integration/duplicate-merge.test.ts>) (38 passed), [review queue](<../tests/integration/duplicate-review-queue.test.ts>) | Verified |

## Audit (5)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Create/update/archive/restore operations are logged. | [Audit writer](<../tests/integration/audit-writer.test.ts>) (8 passed), resident mutation suites and transaction rollback | Verified |
| Actor is recorded. | [Actor identity](<../tests/integration/audit-actor-identity.test.ts>) (12 passed, including end-to-end request/log/audit correlation) | Verified |
| Changes are recorded. | [Audit diff](<../tests/unit/audit-diff.test.ts>) (14 passed), [resident history](<../tests/integration/resident-history.test.ts>) (21 passed), [history E2E](<../tests/e2e/resident-history.spec.ts>) | Verified |
| Audit records are immutable through normal application interfaces. | [Append-only](<../tests/integration/audit-append-only.test.ts>) (15 passed) + [contract](<../tests/unit/audit-append-only-contract.test.ts>) (27 passed); prod runtime-role ACL in [checklist](<runbooks/production-deployment.md>) | Verified in code/DB; pending prod runtime-role ACL check |
| Feature-flag changes are audited. | [Flag administration](<../tests/integration/feature-flag-administration.test.ts>), [delegated administration](<../tests/integration/delegated-feature-flag-administration.test.ts>) | Verified |

## Dashboards (3)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Municipality-wide statistics work. | [Metrics](<../tests/integration/dashboard-metrics.test.ts>) (45 passed), [distributions](<../tests/integration/dashboard-distributions.test.ts>) (19 passed), [dashboard E2E](<../tests/e2e/dashboard.spec.ts>) (10 passed), 15k & 450k scale suites | Verified |
| Barangay statistics work. | [Barangay scope](<../tests/integration/dashboard-barangay-scope.test.ts>) (20 passed), [purok](<../tests/integration/dashboard-purok.test.ts>) (18 passed), [dashboard E2E](<../tests/e2e/dashboard.spec.ts>) | Verified |
| Minors and seniors can be reported. | [Age groups](<../tests/integration/dashboard-age-groups.test.ts>) (18 passed), [demographics reports](<../tests/integration/reports-demographics.test.ts>) (70 passed), [0027 covering index](<../src/db/migrations/0027_dizzy_sentinel.sql>) proven at 450k | Verified |

## Security (5)

| §89 item | Candidate evidence / required verification | Status |
| --- | --- | --- |
| Unauthorized API access is denied. | [Authorization grid](<../tests/integration/authorization-matrix.test.ts>) (466 passed across all 75 route methods) | Verified |
| Cross-barangay access is denied where applicable. | [Authorization grid](<../tests/integration/authorization-matrix.test.ts>) (real resident rows + byte-identical 404s) | Verified |
| Cross-municipality access is denied. | [Tenant isolation](<../tests/integration/tenant-isolation.test.ts>) (30 passed), URL/query/body/id/header/direct API attack evidence in [grid](<../tests/integration/authorization-matrix.test.ts>) | Verified |
| Tenant data is scoped at the server/database-query level. | [Tenant tables](<../tests/integration/tenant-tables.test.ts>) (22 passed), [repository contract](<../tests/unit/tenant-repository-contract.test.ts>) (491 passed) | Verified |
| Feature-flag manipulation cannot bypass permissions. | [Gating E2E](<../tests/e2e/feature-flag-gating.spec.ts>) (3 passed: localStorage, sessionStorage, cookie, query & direct API), [grid](<../tests/integration/authorization-matrix.test.ts>) | Verified |

## #13 gates beyond the §89 bullets

| Requirement / issue-comment delta | Completion evidence required | Status |
| --- | --- | --- |
| Production-like scale, several hundred thousand across two municipalities / many barangays | [Production scale suite](<../tests/scale/production-scale.test.ts>) (300k + 150k residents, 40 barangays/tenant, 30k + 15k duplicate pairs), [results](<runbooks/phase12-scale-results.json>), [before-index](<runbooks/phase12-scale-before-index.json>), [0027 migration](<../src/db/migrations/0027_dizzy_sentinel.sql>), and 15k/100k-audit [scale suite](<../tests/scale/dashboard-scale.test.ts>) (87/87 passed) | Verified |
| Concurrent users / pool behavior / export ceiling / flag latency+hit ratio | 1 / 10 / 25 concurrent workers (33.8 / 95.2 / 102.0 req/s, 0 errors, 90% / 99% / 99.6% flag cache hit rate, 2 SQL queries, flag p95 0.37–2.58 ms; 288,214-row 25.96 MB CSV export in 4.76 s) in [scale runbook](<runbooks/scale-proof.md>) | Verified (local pooled DB); hosted HTTP/SSR load remains separate |
| Automated backups and PITR | Provider settings/entitlement/retention plus successful actual backup id | Pending hosted provider configuration |
| Actual hosted scratch restoration | Approved provider backup/time→branch proof, integrity, vacuum and trigram plans | BLOCKED in session by expired Neon CLI auth (`invalid_grant`); local PG16 rehearsal verified |
| Executable recovery | [Tool](<../scripts/db-recovery-rehearsal.mts>), [safety tests](<../tests/unit/recovery-safety.test.ts>) (19 passed), [runbook](<runbooks/backup-recovery.md>), live 450k local PG16 drill (`mics_test_phase12_scale` → `mics_recovery_phase12`, 14 tables sha256 `ed5b3704a97e700ca811cf76208f8cde97b3b1dd602471e676e1debdb2264490`, VACUUM + both trigram GIN indexes verified in 14.04 ms, exit 0) | Verified locally |
| Safe production Clerk reconciliation | [Script](<../scripts/clerk-role-matrix.mts>) + [reconciliation](<../src/lib/authorization/role-reconciliation.ts>) + [safety tests](<../tests/unit/clerk-role-script-safety.test.ts>) (11 passed) & [unit tests](<../tests/unit/role-reconciliation.test.ts>) (25 passed) | Verified in code; **no prod writes performed** |
| Slugs enabled / membership cap | Verify `slug_disabled=false`; recorded prod cap 5 staff/municipality and explicit pilot or upgrade decision in [deployment checklist](<runbooks/production-deployment.md>) | Documented gate; pending prod cutover |
| Live signed production webhook | Real Svix delivery id→HTTP→mirror row→read-only check; verified on Clerk dev via `webhooks:fanout` + `user-invitation.spec.ts` | Verified on dev; pending prod endpoint smoke |
| Separate runtime-role audit privileges | UPDATE/DELETE/TRUNCATE false for actual role and inherited paths; SQL verification queries in [deployment checklist](<runbooks/production-deployment.md>) | Documented gate; pending prod DB role check |
| Vercel domain environment / per-project DNS / Pro hourly cron | Correct production identity/credentials/DNS values, Pro entitlement and actual authorized scheduled invocation | Documented gate; pending prod cutover |
| Provider-native alerts, no logging vendor | INFO telemetry (`api.request.completed`, `feature_flags.evaluation`, `feature_flags.store_unavailable`), `SENTRY_DSN` removed, [observability runbook](<runbooks/observability.md>) jq rules | Instrumentation verified; external provider alert delivery pending |
| Correlation on every request/log/audit | [Proxy](<../src/proxy.ts>), [API telemetry](<../src/lib/api/telemetry.ts>), [audit-actor-identity](<../tests/integration/audit-actor-identity.test.ts>), [privacy diagnostics](<../tests/unit/error-diagnostic-privacy.test.ts>) | Verified |
| Privacy review prepared vs performed | [Packet](<privacy/production-review.md>), [security review](<runbooks/phase12-security-review.md>) (`pnpm audit` 0 vulnerabilities) | Packet prepared; formal DPO/legal sign-off pending |
| Production deployment / fully configured E2E | [Preflight](<../scripts/e2e-preflight.mts>) (22/22 PASS) + full Playwright suite on `next build && next start` (62 passed, 0 failed, 0 skipped) | Verified on local production build; hosted prod deployment pending |

## Evidence update rule

The lead owns final readiness adjudication. Replace a `pending` with a concrete
artifact/result, never with “tests exist”. Keep hosted blockers visible even if
all code gates pass. No production mutation, provider branch creation, deployment,
commit or worktree is authorized by this ledger.
