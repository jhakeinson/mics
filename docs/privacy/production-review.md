# Privacy review packet — §§73–74 / Phase 12 #13

**Prepared for the data protection officer and legal reviewer; not a completed
privacy impact assessment, legal opinion, certification or production sign-off.**
No real resident examples, phone numbers, tokens, exports or database URLs belong
in this packet. Use synthetic examples and restricted evidence references.

## Accountability and purpose — decisions required

Before production the accountable municipality/platform owners and DPO must:

- [ ] Identify controller/processor roles and responsibilities for each
  municipality, platform operator and subprocessors (Clerk, Neon, Vercel and
  storage/hosting providers). Record contracts, processing instructions, breach
  contacts, subprocessors, locations/transfers and access boundaries.
- [ ] Confirm lawful basis and necessary purposes under applicable Philippine
  privacy requirements for the registry, administrative access, matching,
  statistics, audit and exports. Consent must not be assumed to be the only or
  appropriate basis; counsel determines it. Review handling of minors and
  sensitive personal information rather than treating all fields as ordinary data.
- [ ] Approve resident notices, complaint/access/correction/objection workflows,
  response times, identity verification and escalation. Product features alone
  are not a data-subject-rights procedure.
- [ ] Name approvers for retention, legal holds, exports, deletion and incident
  notification; record policy version, approval date and review date.
- [ ] Complete and sign the formal review **before deployment** (§73).

## Data inventory and flows

| Store / recipient | Data / purpose | Access and remaining questions |
| --- | --- | --- |
| Tenant resident registry in Neon | Names, birth date, sex/civil status/citizenship, address/contact, codes, lifecycle and municipality/barangay ids | Scope and field restrictions apply; DPO must approve necessity of every field, especially contact and birth-date precision |
| Duplicate candidates in Neon | Tenant-local paired resident ids, matching score/signals, decisions and reviewer | Reviewers require duplicate permission and subject reachability; no cross-municipality matching |
| Clerk | Staff identity, credentials/session, organization membership and role; not the resident registry | Confirm actual profile fields and retention/location contract; one organization per municipality |
| Users mirror / invitations | Clerk ids, organization role, invitation state, MICS barangay assignment and ACTIVE/INACTIVE | Membership webhook/reconciliation own Clerk fields; MICS owns scope/status; verify who can administer whom |
| Audit logs | Actor/role, tenant/barangay, entity id, action, changed fields, approved before/after values and correlation id | Append-only; contains identifying information beyond contact numbers and needs its own retention/legal-hold policy |
| Reports / downloaded CSV | Authorized scoped resident rows or aggregate groups, with restricted columns | Leaving the service creates a new copy; download recipients/storage/expiry need policy and training |
| Branding storage / public DNS | Logo/favicon, municipality identity and public domain metadata | Ensure no resident data is uploaded as branding; review storage token scope and public visibility |
| Hosting/database structured logs | Correlation ids, failures, domain names and operational context | No payload/token dumps; provider retention/access and alert recipients must be approved |
| Backups / PITR / scratch | Whole database including archived residents, audit, invitations and internal identifiers | Same sensitivity as primary; restricted operators, encryption, retention, disposal and restore review |

Authoritative field inventory is the [schema directory](<../../src/db/schema/index.ts>)
and the resident [schema](<../../src/db/schema/residents.ts>), not an exported
sample. Review any schema change for purpose/retention/export consequences.
See the [recovery procedure](<../runbooks/backup-recovery.md>) for temporary copies.

## Least privilege and tenant isolation

Implemented controls to verify, not blanket claims of completeness:

- Server hostname resolution derives tenant; inbound `x-mics-*` headers are
  removed; active Clerk organization must reconcile to that tenant. Query/body
  municipality ids cannot authorize access.
- The [role matrix](<../../src/lib/authorization/role-matrix.ts>) grants exact
  organization permissions, and every mutation also checks scope. Barangay roles
  without assignment have **no access**. Flags are capabilities, not grants.
- Platform `super_admin` is a separate metadata authority and must not be granted
  through organization permissions. Re-read platform authority where caching
  could otherwise skip it. Staff deactivation uses MICS status immediately,
  ahead of session-token refresh.
- Runtime database identity must be separate/restricted where feasible; verify
  explicit UPDATE/DELETE/**TRUNCATE** denials on audit for that identity and all
  inherited grants. ACLs and triggers cannot constrain a determined owner or
  provider superuser. [Deployment checks](<../runbooks/production-deployment.md>)
  record these limitations rather than promising tamper-proof storage.
- Human operator access to provider consoles, backups and role tools needs MFA,
  least-privilege membership, approval logs, offboarding and periodic review.
  These operational controls are pending verification, not automated by RBAC.

Evidence: [authorization grid](<../../tests/integration/authorization-matrix.test.ts>),
[tenant isolation](<../../tests/integration/tenant-isolation.test.ts>),
[session resolution](<../../tests/integration/session-resolution.test.ts>) and
[platform scope](<../../tests/integration/platform-scope.test.ts>). The Phase 12
assembled-system attack suite and hosted browser results must be attached by QA.

## Data minimisation and audit review

The resident [audit projection](<../../src/modules/residents/auditable.ts>) never
copies a mobile number into audit values. It records `mobileNumberRecorded`;
a number-to-number edit names the changed field while withholding both values.
This is deliberate because `org:audit:read` does not entitle a reader to mobile
numbers. Server serialization enforces field restrictions; hidden UI fields
are not a control. Exports and phone search must respect the same field grant.

Other identifying values **do exist in audit history** (including names,
addresses and email); mobile minimisation is not anonymisation of the trail.
The DPO must assess whether each is necessary and proportionate and whether
future changes should retain less. Logs must not become a substitute raw audit
payload. Avoid names/contact in error messages, URLs and incident attachments.

[ADR-0024](<../adr/0024-a-records-history-is-gated-by-reachability-not-by-the-rows-barangay.md>) records history access by
current subject reachability rather than each historic row's barangay. Review
its accepted narrow identifier disclosure and cross-barangay history consequences
with the municipality; do not silently describe history as strictly row-barangay
isolated.

## Controlled export

- Export needs the resource permission **and** server-derived tenant/barangay
  scope; report capability flags cannot bypass it. Contact columns remain
  withheld if the actor cannot read them. CSV formula defenses are not a
  substitute for authorization.
- Resident export is audited and counted before the first byte. The count must
  use exactly the stream's predicate; record filters/count/actor, not a duplicate
  full export inside audit. Test interrupted/erroring downloads and denial too.
- Audit exports apply field redaction; platform audit has no export surface.
- DPO/municipality must approve export purpose, recipient/role, approved device
  and storage, transmission encryption, expiry, onward disclosure and deletion.
  A browser download cannot be remotely recalled or erased by the platform.
- Set a monitoring/review process for unusual export volume. An audit event
  proves an attempt/authorized start, not receipt of every streamed byte.

Evidence: [export audit](<../../tests/integration/resident-export-audit.test.ts>),
[resident export](<../../tests/integration/resident-export.test.ts>) and
[audit redaction](<../../tests/unit/audit-export-redaction.test.ts>).

## Retention / archival / secure deletion — open policy, not implemented expiry

**No automatic retention/purge schedule is evidenced.** Archive is a reversible
soft delete; merge preserves absorbed records. Neither is secure deletion.
Append-only audit has no approved retention/archival policy today. It is unsafe
to invent legal retention periods or delete historical evidence to claim closure.

| Data class | Proposed decision owner | Required policy before production |
| --- | --- | --- |
| Active resident / archived / merged | Municipality records officer + DPO/legal | Purpose/retention trigger, required statutory duration, legal holds and final disposition |
| Audit trail | DPO/legal + security/records officer | Minimum/max retention, archival access, integrity evidence, lawful disposal mechanism compatible with append-only controls |
| Staff identity/mirror/invitations | Platform + municipality + Clerk contract owner | Offboarding, inactive record retention, abandoned invite expiry and Clerk deletion coordination |
| CSV exports / reports | Exporting municipality + DPO | Recipient, permitted storage, expiry, legal hold and deletion attestation |
| Logs / alerts | Security + hosting owner + DPO | Short operational retention, no payloads, access review, provider expiry |
| Backups / PITR / scratch / temp dumps | Infrastructure owner + DPO | Restore window, encrypted storage, automatic expiry, hold process and deletion evidence |

Required deletion procedure design: verify requester and lawful authority,
resolve legal holds/statutory obligations, enumerate primary/derived/export/
backup copies, assess referential/audit consequences, obtain two-person approval,
record a non-PII decision trail, execute via a separately reviewed privileged
maintenance path and verify provider retention expiry. No ad hoc hard DELETE,
audit-row edit or DB reset is authorized by this document. Existing soft-delete
and append-only invariants remain intact pending a reviewed policy/implementation.

Backup expiry means removed data may remain in historic snapshots until the
approved window lapses. A restored point can resurrect records erased later;
maintain a controlled post-restore suppression/deletion reconciliation procedure
and replay it before promotion when a lawful deletion policy is implemented.
For SSDs/provider snapshots, ordinary file unlink or database DROP is not proof
of physical erasure. Prefer encrypted ephemeral media and provider/key-expiry
assurances; avoid promises the platform cannot substantiate.

## Reviewer acceptance / evidence register

- [ ] Inventory/purposes/lawful basis, controller/processor contracts and transfers approved.
- [ ] Access matrix and operator/provider access reviewed; staff offboarding rehearsed.
- [ ] Tenant attacks, header spoofing, cross-tenant indistinguishable denials and
  field/export restrictions executed against assembled application.
- [ ] Audit minimisation and ADR-0024 consequences accepted; identifying historic data mapped.
- [ ] Retention schedule, legal holds, deletion mechanism and backup resurrection handling approved.
- [ ] Automated backups/PITR and hosted restoration evidenced; scratch and dump disposal signed.
- [ ] Breach response, resident requests, notices and export handling trained/documented.
- [ ] DPO/legal reviewer, date, conditions, restrictions and next review recorded
  in the restricted review system (not resident data in this repository).

**Release decision: pending.** No formal review, provider backup policy,
production ACL verification, production signed webhook, or legal retention
approval is claimed by this packet.
