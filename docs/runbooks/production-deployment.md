# Production deployment gate — Phase 12 / #13

**Status: prepared, NOT a production deployment or authorization to write.**
Each unchecked item is a release gate. Record owner, UTC time, deployment SHA,
provider project/instance/branch identifier (not keys), result and restricted
artifact reference. A green local suite is not proof of a hosted setting.
The issue's comments are part of this checklist, not optional background.

## Before any change

- [ ] Name the approver, operator, rollback owner, maintenance window and abort criteria.
- [ ] Obtain explicit approval before production writes, deployment, provider branch
  creation, role reconciliation or invitation fixtures. No script here grants it.
- [ ] Select the exact provider accounts/projects and review the planned diff. Do
  not trust a CLI's default instance, an inherited environment or a dev URL.
- [ ] Run lint, typecheck, unit, serial integration, assembled attack matrix,
  dependency/configuration review and production build. Save counts and failures;
  never count skipped authenticated browser tests as passed.
- [ ] Close the scale/load/export/flag-cache gates in the
  [§89 ledger](<../phase-12-definition-of-done.md>) and retain timings/plans.
- [ ] Obtain formal privacy/legal sign-off on the
  [review packet](<../privacy/production-review.md>). This phase prepares it;
  implementation is not legal approval. Resolve retention/deletion decisions.
- [ ] Configure automated provider backups and retention/PITR window; prove a
  hosted scratch restore using the [recovery runbook](<backup-recovery.md>).
  Current hosted rehearsal is **not evidenced**: Neon CLI authentication refresh
  returned `invalid_grant`; a human must reauthenticate before the lead can run it.
  A local fallback does not satisfy this hosted gate.

## Environment and deployment identity

Compare every key in the tracked [environment template](<../../.env.example>)
with the deployment secret store, not copied terminal output. Never log values,
run shell tracing, paste `env`, commit a dump or use keys in CLI arguments.
CI remains secret-free and uses placeholders; do not move production secrets there.

- [ ] `DATABASE_URL` is the intended pooled request URL and
  `DATABASE_URL_UNPOOLED` the direct endpoint for migrations/transactions. Verify
  hostname/database/role out-of-band; do not display passwords.
- [ ] Clerk publishable key and `CLERK_SECRET_KEY` belong to the **same prod
  instance**. Pull into a controlled secret store only; `clerk env pull --instance
  prod` writes keys and must not be run into tracked files or printed to logs.
- [ ] `CLERK_WEBHOOK_SIGNING_SECRET` is the production endpoint's own secret;
  neither dev relay token nor dev signing secret is valid here.
- [ ] `NEXT_PUBLIC_ROOT_DOMAIN` and `PLATFORM_HOSTNAMES` are exact production
  hostnames. Development `.localhost` behavior is not a public DNS test.
- [ ] Production branding upload `BLOB_READ_WRITE_TOKEN` is scoped to the intended
  storage project; upload/download/cache behavior is smoke-tested.
- [ ] `FEATURE_FLAG_ENVIRONMENT=production`, fail-safe remains false, cache TTL is
  approved, tenant overrides and disabled MVP+ flags are reviewed. Classification
  age thresholds are explicitly reviewed with the municipality.
- [ ] Set `VERCEL_ENV=production` even on a non-Vercel host. A production build
  alone does NOT set this provider boundary; a misidentified environment with
  absent credentials selects the no-op registrar and falsely reports activation.
- [ ] Set `VERCEL_API_TOKEN`, `VERCEL_PROJECT_ID`, and `VERCEL_TEAM_ID` for a team
  project. Absent production credentials refuse activation; real credentials
  enable real provider calls in **any** environment. Isolate preview projects.
- [ ] Verify `VERCEL_DNS_APEX_IP` and `VERCEL_DNS_CNAME_TARGET` against this
  project's domain card. These targets are per-project, not universal defaults.
- [ ] Set a dedicated strong `CRON_SECRET`, verify Vercel injects its bearer header,
  and rehearse rotation without putting the value into logs or command history.
- [ ] Review `LOG_LEVEL`; providers retain structured JSON and correlation ids.
  No logging vendor/SDK is adopted; remove unused `SENTRY_DSN` templates unless a
  concrete reviewed use exists. Record provider retention and access controls.
  See the [observability runbook](<observability.md>).

## Database migration and application-role audit ACL

- [ ] Confirm backup/PITR restoration point and read migration SQL before running
  `pnpm db:migrate` over the **direct** approved production URL. Save migration
  versions and timing, not the connection string. An application rollback does
  not reverse a migration; use a forward fix or approved recovery plan.
- [ ] Separate the restricted runtime application role from the migration owner
  where feasible; runtime must not be superuser, table owner or inherit an owner
  role, nor possess DDL/role-management rights.
- [ ] Migration 0018 revokes audit UPDATE/DELETE only from PUBLIC and its
  `current_user`. If the runtime role differs, explicitly revoke UPDATE/DELETE
  on `public.audit_logs` from that role **and inherited grant paths**. Review
  blanket `GRANT ... ON ALL TABLES` and default privileges after every migration.
- [ ] Also revoke TRUNCATE from the runtime role and inherited paths in production.
  Migration 0018 intentionally does not protect TRUNCATE for local test teardown;
  the source scan is not a database ACL. Do not weaken the test environment.
- [ ] Verify as the actual runtime role, without touching rows:

```sql
SELECT current_user,
       has_table_privilege(current_user, 'public.audit_logs', 'UPDATE') AS can_update,
       has_table_privilege(current_user, 'public.audit_logs', 'DELETE') AS can_delete,
       has_table_privilege(current_user, 'public.audit_logs', 'TRUNCATE') AS can_truncate;
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb
FROM pg_roles WHERE rolname = current_user;
SELECT tgenabled FROM pg_trigger
WHERE tgrelid = 'public.audit_logs'::regclass
  AND tgname = 'audit_logs_no_update_or_delete';
```

  All three privilege results must be false; trigger must be enabled. The
  migration owner/superuser can defeat protection: do not call the trigger alone
  tamper-proof. A separate reviewed scratch test proves update/delete denial.
- [ ] Verify reference integrity, expected tenant counts, extensions and index
  definitions; do not seed fixture residents or truncate production tables.
- [ ] Review the seed script before approving seeded `super_admin` creation;
  verify the intended Clerk account has platform `super_admin` metadata and can
  operate without an organization. Ordinary organization permissions must not
  authorize platform operations (§21.4). Do not bulk-seed demo tenants to prod.

## Clerk instance provisioning

- [ ] Run `clerk whoami` privately; verify linked app and exact production
  instance. Named `prod` is mandatory; ids, `production`, `live`, implicit default
  and aliases are intentionally refused by the role tool.
- [ ] Verify organization slugs are enabled (`slug_disabled=false`). The issue
  records this was already enabled on prod; a recreated instance needs it again.
  Slugs are provisioning retry-adoption keys; a disabled setting leaves tenants
  stuck PROVISIONING. Changing the setting needs explicit write approval.
- [ ] Verify production `max_allowed_memberships`. The recorded free-tier cap is
  **5 staff per municipality** (dev was unlimited). Record pilot staffing, actual
  current cap and approved upgrade/capacity plan BEFORE inviting a sixth member.
- [ ] Provision missing §21.2 roles and §21.3 permissions explicitly after
  reviewing the [matrix](<../../src/lib/authorization/role-matrix.ts>). The tool
  reconciles edges, not objects; missing objects exit 2, never silently create.
- [ ] Run the explicit **read-only** production drift check:

```bash
pnpm exec tsx scripts/clerk-role-matrix.mts --instance prod --allow-production
```

- [ ] After review/approval of that plan only, apply with both acknowledgements:

```bash
pnpm exec tsx scripts/clerk-role-matrix.mts --instance prod --allow-production --apply --confirm-production prod
```

  Check exits 0 only on no drift; 1 means drift; 2 means refusal/blocker/failure.
  Apply re-reads to verify convergence. Preserve the plan, approver and rerun
  check, not provider raw output. This release has **not** run prod apply.
- [ ] Verify one Clerk Organization per municipality, idempotent provisioning,
  hostname-to-organization reconciliation, scope assignment and immediate MICS
  INACTIVE denial under a still-valid session.

## Live signed webhook smoke — mandatory

- [ ] Register a real production Svix/Clerk endpoint at the deployed HTTPS
  `/api/webhooks/clerk`, subscribe to the membership events the handler consumes,
  configure its signing secret and retry monitoring. **No local relay in prod.**
- [ ] With separately approved disposable pilot membership, deliver a real signed
  membership event via Clerk/Svix. Capture event id, HTTP status, correlation id
  and resulting scoped mirror row id privately. Do not fabricate a signature or
  count a mocked integration test as this check: the live NextRequest class-copy
  regression in the issue passed every ordinary test but rejected every delivery.
- [ ] Run `pnpm db:mirror:check --municipality <approved-id>` against the exact
  deployment configuration. It writes nothing; require no drift and review notices.
  Never run reconcile without approval: it writes the mirror.
- [ ] Complete invitation acceptance end to end, confirm scope starts fail-closed
  until assigned, test a duplicate/retried event, then remove only the approved
  fixture through normal Clerk/application paths. Record cleanup and audit ids.

## DNS, domains, schedule and observability

- [ ] Verify platform hostname, wildcard tenant DNS, TLS and a real municipality
  hostname. Unknown and registered-but-unverified domains must return the same
  404; cross-tenant domain collisions must not name the owner.
- [ ] Exercise custom-domain verification/activation with project-specific DNS,
  expiry and provider failure. Known #143 limitation: removed domains cannot be
  re-registered by their previous municipality without operator SQL; accept an
  explicit pilot restriction or resolve it before rollout, never improvise SQL.
- [ ] Confirm Vercel plan fit. [Schedule](<../../vercel.json>) uses a daily cron
  (`0 0 * * *`) so it deploys on Hobby and Pro; upgrade to Pro before tightening
  to an hourly cron or for commercial production use.
- [ ] Verify an actual authorized scheduled run of `/api/cron/domains/recheck`,
  its backoff/give-up behavior, and unauthorized denial. There is no local cron;
  follow the [schedule runbook](<scheduled-domain-rechecks.md>).
- [ ] Provider alerts tested for error rate, tenant resolution, signature and
  webhook processing failures, domain verification/provider failures and flag
  provider failures. Include the audited actions
  `municipality_domain.verification_abandoned` and
  `municipality_domain.activation_abandoned` (null actor, `scheduled_job` role).
- [ ] Trigger approved synthetic failures, record provider alert ids and delivery
  to on-call. A document describing an alert is not configured alerting.
- [ ] Prove request correlation id travels through response, every structured log
  and related audit row; verify cache hit/miss and flag latency under load.
- [ ] Run configured authenticated E2E against a production-like deployment,
  recording passed/failed/**skipped** counts, exact host, SHA and fixture setup.
  [E2E runbook](<e2e.md>) prerequisites are checked each time.

## Promotion / abort

- [ ] Release owner signs every outstanding gate in the [ledger](<../phase-12-definition-of-done.md>).
- [ ] Promote only the reviewed artifact. Smoke authentication, platform admin,
  two tenants, resident reads/mutations/export and background work with approved
  fixtures. Observe provider alerts during the agreed watch window.
- [ ] On unexpected writes, disclosure, authorization drift or a failed migration:
  stop rollout, revoke compromised credentials if needed, preserve restricted
  evidence, and invoke the [recovery procedure](<backup-recovery.md>). Never
  restore over production as an automatic rollback.
