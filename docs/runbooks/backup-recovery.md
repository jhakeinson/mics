# Backup and recovery rehearsal — §74 / #13

**Status: executable prepared; hosted PITR/restore NOT yet proven.** The provider
CLI refresh returned `invalid_grant` in this session. Human reauthentication and
an approved lead-run hosted drill remain release gates. Never substitute unit
mocks, a local logical dump or a branch that already has source rows for a
provider backup/PITR restore.

## Ownership and backup policy (approve before production)

| Decision | Required record | Current readiness |
| --- | --- | --- |
| Accountable owner / deputy | Named on-call and tested access | Awaiting operator |
| Automated backup | Provider project/branch, schedule, successful backup id and monitoring | Not evidenced |
| PITR | Plan entitlement, earliest/latest recoverable time, retention/window and restore cost | Not evidenced |
| RPO | Approved maximum lost time; compare chosen recovery point with incident | Proposed ≤1 hour, NOT an agreed guarantee |
| RTO | Approved maximum outage; time restore + checks + promotion | Proposed ≤4 hours, NOT measured |
| Retention / disposal | DPO-approved schedule, legal holds, encrypted storage and expiry | Pending [privacy review](<../privacy/production-review.md>) |
| Drill | Backup id/time → separate scratch branch, integrity and query-plan artifacts | Local 450k PG16 drill verified (`mics_recovery_phase12`, exit 0); hosted PITR pending `neon auth` |

Enable the provider's automated backups/PITR for the **exact production branch**;
record settings and inspect a real successful restore point. Do not assume a
plan name guarantees a window. Restrict backup, branch and connection-string
access to authorized operators; require MFA, time-limited approvals and access
logs. Backups, replicas, scratch branches, dump files and support attachments are
resident data, not harmless infrastructure metadata.

## Two different exercises

1. **Provider restore/PITR proof (mandatory hosted gate):** after approval, the
   lead restores an actual provider backup or timestamp to a new isolated scratch
   branch via the authenticated provider CLI. Capture backup/time, parent and
   scratch branch ids, endpoint, chosen RPO, start/finish and observed RTO in a
   restricted incident record. Do not print a connection string. Ensure no app,
   cron, webhook or preview deployment points at that branch. The provider's
   snapshot is not compared to today's changing production row count; use a
   quiesced point-in-time manifest or the provider snapshot/restore verification,
   and review known loss since that point. Verify the restored dataset, migration
   state, tenant/reference integrity, audit trail, and VACUUM/query plans below.
2. **Repeatable logical restore tool (implemented here):**
   [rehearsal executable](<../../scripts/db-recovery-rehearsal.mts>) takes a
   consistent read-only exported snapshot, runs a custom-format `pg_dump`,
   restores it to a separately approved **existing empty** scratch database,
   compares every user table's row count and deterministic digest (including
   audit rows/migration ledger), validates FK/check constraints, vacuums, and
   explains the real trigram search predicate. This proves an actual logical
   restore; it does **not** configure automated backups, create a branch or prove
   the provider's historic PITR retention.

Use the tool on a **provider-restored branch as its source** and a second empty
scratch target if you want its exact snapshot/digest checks after a provider
restore. That proves the restored branch can itself be dumped/restored; it does
not by itself prove the historic branch equals the requested production point.
Keep those two evidence statements separate. No production overwrite is offered.

## Executable safety contract

- Sources/targets come only from `RECOVERY_SOURCE_URL` / `RECOVERY_TARGET_URL` in
  an operator-controlled process environment. They are one-off tool inputs, not
  application/server configuration. Never put URLs/passwords in argv or shell
  history, echo them, use shell tracing, or pass them to chat. Prefer a protected
  secret runner/file outside tracked files. Clear them when done.
- Exact `--confirm-scratch HOST:PORT/mics_recovery_NAME` is mandatory. This is
  an acknowledgement, not provider ownership proof: operator/lead must verify
  endpoint → approved scratch branch in the provider before running.
- The target database must be named `mics_recovery_[a-z0-9_]+`, pre-created by an
  approved operator, not contain any user tables/sequences/views, and be isolated
  from applications/other operators for the drill. The tool never creates,
  drops, truncates, cleans, resets or promotes databases/branches. It refuses a
  rerun into the restored nonempty target; allocate a new empty approved scratch
  DB instead. No automatic destructive cleanup on failure.
- Local mode permits only `localhost`/`127.0.0.1` at port **5434**, with distinct
  source/target database names (aliases cannot bypass same-name refusal). The
  target is never the source. Arbitrary remote hosts and local ports are refused.
- Hosted mode permits only distinct **direct** `ep-….neon.tech` endpoint hosts,
  port 5432 and `sslmode=verify-full`. Pooler hosts, matching hosts, missing
  credentials, fragments and URL options capable of redirecting libpq are refused.
- Host PostgreSQL tools must match the source/target major. With local PG16 and
  host PG18, use `--local-container`: this calls only the existing fixed
  `mics-postgres-test` container's PG16 tools. It does not start a container,
  create a DB or put a dump inside Docker. Never use this flag for hosted URLs.
- Secrets go to child-process environment, never arguments or inherited libpq
  override variables. Dump/restore diagnostics are withheld because provider
  errors can include credentials or resident values; inspect them only in a
  separate approved secure diagnostic session. No shell interpolation is used.
- Archive is created exclusively with mode 0600 in a random 0700 temp directory,
  streamed through file descriptors, and removed in `finally` after verifying
  the resolved absolute cleanup path. Do not redirect dumps into the repository.
  SIGKILL/power loss can leave a private file; inspect and remove only the exact
  verified drill directory. Ordinary unlink is **not guaranteed secure erasure**
  on SSD/snapshots; use encrypted ephemeral storage and destroy its key/expiry
  according to the DPO-approved policy.
- Restore is single-transaction, exit-on-error, no-owner, no-privileges. **No
  `--clean`, `--create`, trigger disable or source mutation is used.** All
  connections close; failure leaves scratch quarantined, not automatically dropped.
  A trusted, authorized MICS source is required: restoring SQL from an untrusted
  database is code execution, not a safe import format.

## Local operator/lead exercise

Reserve the shared DB slot with the lead first; no integration/scale suite may
truncate the source during a drill. The source must contain migrations,
residents, audit rows and preferably two municipalities; a seed-only DB has no
residents. The tool refuses a no-resident query-plan rehearsal.

1. Lead creates an approved empty `mics_recovery_drill` database in the shared
   local PG16 container, owned by the approved drill role. This is an explicitly
   approved database write, **not a production branch creation**.
2. Populate the two process URL variables privately. They are intentionally not
   shown in an example shell assignment: secret-bearing commands persist in
   history. Source is the dedicated approved local fixture database, not Neon dev.
3. Run only after lead approval:

```bash
pnpm exec tsx scripts/db-recovery-rehearsal.mts --confirm-scratch localhost:5434/mics_recovery_drill --local-container
```

4. Save the JSON report to restricted evidence storage. It contains counts of
   tables and query plans, not residents or URLs. Exit 0 means integrity, vacuum
   and both expected trigram indexes observed; exit 1 means integrity/vacuum
   succeeded but query-plan review is required (small tables can legitimately
   scan); exit 2 means refusal/failure and is **not a successful rehearsal**.
5. Inspect tenant/reference consistency and audit append-only trigger/ACLs as
   below. Quarantine scratch; record explicit authorized disposal separately.

## Hosted logical restore exercise (lead runs after approval)

Verify the exact source and scratch branch ids/endpoint mapping and the backup
point first. Create an empty database with the required scratch name on a
**different** approved endpoint; provider-branch creation is outside the tool.
Load the two direct verified-TLS URLs privately, then:

```bash
pnpm exec tsx scripts/db-recovery-rehearsal.mts --confirm-scratch ep-APPROVED-SCRATCH.REGION.aws.neon.tech:5432/mics_recovery_drill
```

The uppercase placeholder is deliberately not a real accepted host. Substitute
only the verified endpoint, never a production endpoint. Do not use a production
application secret as a scratch runtime credential. Restrict the scratch branch
network and access as strictly as production while it holds resident data.

## Integrity, vacuum, plans and application checks

- The exported snapshot covers source digests and dump simultaneously; restored
  values are compared per table without displaying PII. Restore recreates and
  validates constraints; invalid FK/check constraints fail. Review row counts
  per tenant in the restricted manifest, municipality/barangay links, users'
  scope links, duplicate composite references and migration ledger. Sequence
  allocator/default/function/extension behavior and business invariants still
  need application checks; a matching digest is not proof of authorization.
- The tool vacuums/analyzes residents and audit logs, then captures a tenant-scoped
  query with the same name `%` + similarity threshold and concatenated-address
  `ILIKE` expression as the production search. Confirm both
  `residents_normalized_name_trgm_idx` and `residents_address_trgm_idx`. It never
  sets `enable_seqscan=off` to manufacture a passing result.
- Bulk restore/backfill/import fills GIN pending lists. #13's Phase 6 comment
  measured ~6× slower search before VACUUM; `ANALYZE` alone is insufficient.
  Check index-only counts' heap fetches after VACUUM too. Repeat the
  [scale proof](<scale-proof.md>) on an isolated restored fixture at production
  scale (not the shared production DB), including list/search rows and counts,
  every dashboard/report, counted filtered export and all five audit indexes.
  A toy restore is not a hundreds-of-thousands performance baseline.
- `--no-privileges` intentionally avoids granting restored source access to
  scratch. Before any approved promotion, reapply reviewed application grants,
  including separate-role audit UPDATE/DELETE/TRUNCATE revocations and trigger
  verification in the [deployment checklist](<production-deployment.md>).
- Never connect a restored branch to the live Clerk webhook/cron/domain registrar
  just to browse it. Use isolated credentials/no-op provider configuration and
  approved synthetic identities. Run configured app/E2E authorization checks with
  two municipalities, audit history/export and denied cross-tenant references.

## Incident recovery and promotion (human-controlled)

1. Declare incident; stop unsafe writers/cron/delivery only under approval, keep
   original DB immutable as evidence, preserve incident correlation/event ids.
2. Select an approved last-known-good backup/time within measured RPO; restore
   **to scratch**, not in place. Record loss interval and pending webhook events.
3. Run integrity, tenant, privacy, audit ACL and vacuum/plan checks. Decide how
   to replay valid post-point writes without resurrecting archived/deactivated
   records, replaying exports, or double-applying provisioning. Reconcile Clerk
   mirror with read-only check before approving any repair.
4. Incident owner approves cutover and rollback target. Update secrets/endpoint
   atomically through the deployment provider, not ad hoc repository edits;
   restart/verify workers and sessions. No tool here can perform this step.
5. Smoke the deployment, real signed webhook and scheduled checks; watch alerts.
   Record actual RPO/RTO. Keep the original branch until evidence/legal hold and
   rollback retention expire.
6. DPO/owner authorizes deletion of scratch/dumps/temporary credentials and records
   provider deletion/expiry evidence. Never claim deleting a logical DB erases
   provider PITR snapshots, SSD blocks, exported files or every replica.
