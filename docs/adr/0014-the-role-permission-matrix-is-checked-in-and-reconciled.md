# The role-permission matrix is checked in, and the instance is reconciled to it

§21.2 declares four organization roles and §21.3 declares twenty-seven
permissions, and until #56 the only statement of which role held which was the
Clerk dashboard. `org:municipal_admin` held all twenty-seven and the other
three held none — a half-provisioning left behind by verifying Phase 3's
branding editor, which needed one real signed-in administrator and nothing
more. So the work was a reconciliation against a declared matrix, and the
first decision was where the declaration lives.

**The matrix is source, in the repository, and the instance is derived from
it.** `src/lib/authorization/role-matrix.ts` is the single written statement;
`scripts/clerk-role-matrix.mts` makes the instance agree with it. The
alternative — the dashboard as the authority, with the repository silent — is
what we had, and its cost is that a role gaining `org:user:deactivate` is
invisible to every diff and to every test. Checked in, the same change is a
line in a reviewed file, and the gap between what the instance grants and what
the platform intends is `pnpm clerk:roles:check` rather than a discovery.

**The values are `OrganizationPermission`, so a misspelling is a type error.**
This is the failure mode worth designing against, because it is the quiet one:
Clerk accepts `org:resident:updte` as a permission nobody holds, the grant
succeeds, and every check against `org:resident:update` refuses everybody. A
route that refuses everybody looks like a bug in the route. Drawing the matrix
from the closed set §21.3 already declares moves that from a runtime mystery to
`pnpm typecheck`.

**Only `org:municipal_admin`'s list is derived; the other three are written
out.** "Every organization permission" is what the tenant's administrator holds,
so transcribing twenty-seven lines would create exactly one bug — a
twenty-eighth permission added to §21.3 and forgotten here, leaving the role
whose whole definition is *all of them* the one missing the new one. The other
three roles are enumerated, because each entry is a decision. The two barangay
lists compose, so "a barangay administrator additionally carries…" is how the
code reads too, and `permissionsForRole` deduplicates what composition repeats.

**A municipal employee's inability to mutate a resident is a property of the
instance.** §78 asks for "reads every barangay, mutates none", and the
temptation is to satisfy it in a route handler, which is where the denial test
would live. It is satisfied here instead: `org:resident:create`, `update`,
`archive` and `restore` are absent from the role, so the permission never
reaches the session and no handler written later can find it there.
CODING_STANDARDS 1.6 says the server enforces independently of the UI; this is
the same argument one layer down — the token enforces independently of the
handler.

**`org:feature_flag:update` goes to the municipal administrator, and to nobody
else.** That is Phase 4's requirement rather than this phase's invention: §36's
delegated administration needs an administrator who may write a delegable flag
for their own municipality, and its route-handler seam already checks this
permission. Which flags they may write remains the flag definition's answer
(ADR-0012), so holding the permission is not being able to write a
platform-controlled flag — the two are deliberately different questions, and
neither is a feature gate (CODING_STANDARDS 1.5).

**Nothing in the matrix can name a platform permission.** §21.4's
`municipality.*` and `platform.*` are checked against `super_admin` and can
never arrive in an organization token. The type makes them inexpressible here,
and `tests/unit/role-matrix.test.ts` asserts it anyway, because the
inexpressibility is the point rather than an artefact of the current type.

**The reconciliation is planned as data and executed as a thin shell.**
`planRoleReconciliation` is pure: it takes the instance's roles and permissions
and returns the grants and revokes, so everything that could be wrong about
*which* calls to make is unit-testable without an instance (CODING_STANDARDS
8.1). Idempotence is therefore a property of the plan — against an
already-correct instance it is empty, which a test asserts rather than an
operator observing it. Grants precede revokes within a role, so an interrupted
run never leaves a role holding less than both the matrix and the instance
agreed on.

**Clerk's own `org:admin` and `org:member` are left alone, and the run says
so.** They are system roles carrying system permissions and are no part of
§21.2. The four roles that *are* are reconciled exactly, including a system
permission that found its way onto one of them: #56 asks that each role hold
exactly what the matrix declares, and a role's permissions being a superset is
the drift a review of the matrix file would not catch.

**Production refuses before the first read.** `resolveInstanceTarget` allows
`dev` and nothing else — not `prod`, not an instance id, and not an unnamed
instance, because the `clerk` CLI's own default is whichever instance the linked
application resolves to and that is the one thing a reconciliation must not
inherit. §Phase 12 (#13) owns provisioning production, and widening the allowed
list is the reviewable diff it will make.

**The script goes through the `clerk` CLI and reads no environment.** The CLI
is authenticated on the machine and resolves the instance's secret key itself
(AGENTS.md), so nothing in the repository holds a credential for this and
CODING_STANDARDS 3.2 has nothing to catch. It spawns with stdin closed rather
than inherited: the CLI accepts a request body on stdin, and an open pipe it
will never receive anything on is a request it waits forever for.

**What this does not do is provision the role and permission objects.** Those
are §16.4's, created once per instance and shared by every municipality; this
reconciles the edges between them. A missing role or permission is reported as
a blocker and stops the run, rather than being created silently or skipped —
either would let a reconciliation report success having done half its work. A
revoke raises the same blocker, which is why `PERMISSION_ABSENT` carries a
`string` and not an `OrganizationPermission`: a role can hold a key the
instance's permission list does not carry, and that is the one path on which a
run could otherwise report success while leaving a role holding more than the
matrix declares.

**A full page of results is refused rather than paginated.** The script asks
for two hundred of each and treats a response of exactly that many as
untrustworthy. §21.3 declares twenty-seven and §21.2 four, so paginating would
be code for a case that would mean something had gone very wrong — but reading
a truncated page silently is worse than stopping: the plan would see fewer
permissions than the instance has and emit spurious blockers, or fewer roles
and revoke from a role it had read as bare.
