# A barangay name is the municipality's, and the conflict answers a field

§55 gives the municipality an interior, and §60 fixes the one constraint that
makes a multi-tenant register of it possible at all:
`UNIQUE(municipality_id, name)`. "Barangay 1" is a name almost every
municipality in the country uses. A table-wide unique index on `name` would
mean the second tenant onboarded could not finish its own setup, and the
platform would have discovered that from a support ticket.

**Both unique constraints are scoped to the municipality, including the PSGC
code's.** The name's scoping is §60 verbatim. The code's took an argument.

A PSGC code is the *national* identifier for the unit, so a platform-wide
unique looks like the right constraint, and that is what this landed with
first. It does not survive CODING_STANDARDS 7.2. Refusing municipality A's code
because municipality B already quoted it has to tell A which field to correct,
and that answer confirms a row exists in another tenant — which §15 forbids as
plainly as it forbids reading one. Refusing without saying why is no better: it
leaves an administrator with a form they cannot correct, which is the failure
§85 exists to prevent. There is no wording that is both honest and silent.

So the code is unique within the municipality, which is also what §60 asks of a
unique constraint by default — it names only hostnames and resident identifiers
as platform-wide, and barangay PSGC codes are on neither list. What the scoped
constraint still catches is the mistake an administrator can act on: the same
code typed twice into their own roster. Two municipalities colliding nationally
is a data-quality question, and Phase 7 is where such a thing has somewhere to
be reported; a unique index whose violation cannot be explained is not that
place. Nulls are distinct in Postgres, so the units whose code is not confirmed
yet stay unconstrained, which is what keeps the nullable column reachable.

`tests/integration/tenant-tables.test.ts` pins both constraints in both
directions, because a fixture that gave each demo tenant distinct names would
pass identically under the wrong index.

The seed carries the same property: `demoBarangays` gives all three demo
municipalities the same roster of names, so §60 is demonstrable locally rather
than asserted. Their PSGC codes are still derived from the municipality's own —
a barangay's national code is its municipality's with the last three digits
naming the barangay — so every demo code is distinct across the whole fixture,
which the table no longer requires but real codes have.

The seed's barangay insert is the one `onConflictDoNothing` in the file with no
arbiter named, and two constraints is why. An administrator who renames a demo
barangay leaves a row that no longer matches on `(municipality_id, name)` but
still holds its `psgc_code`, so an arbitrated conflict would meet the *other*
constraint as a unique violation and `pnpm db:seed` would stop being re-runnable
against exactly the database somebody had been working in.

Case folding was considered and not adopted. §60 says
`UNIQUE(municipality_id, name)` and the acceptance criteria repeat it, so
`lower(name)` would be a stricter constraint than the specification states and
an invisible one in the DDL. "Barangay 1" and "barangay 1" therefore coexist
today; a phase that wants them not to should say so in the PRD first.

**A duplicate name is a field-level validation answer, not a conflict and not
a 500.** This is the reason the error contract grew a field.

`ApiErrorBody.error` gained an optional `fieldErrors` map, and `AppError` an
option that fills it. Everything else about §85 is unchanged: the code still
owns the plain-language message, the technical detail still never leaves the
server, and `fieldErrors` is absent from every failure that did not blame an
input, so a caller cannot read "this was about a field" out of one that was not.

The narrow exception is deliberate. A code's message can only say which *kind*
of failure this is; a field answer has to name the correction, and only the
check that failed knows what it was. The browser parses the same zod contract
the route parses (CODING_STANDARDS 1.6, 2.4), so the only refusals it cannot
produce for itself are the ones that took the database to discover — and §60's
is exactly one of those. Reported as a bare `CONFLICT`, the form would show
"That change conflicts with the current data. Please reload and try again",
which is not true and would not help: the administrator has to change what they
typed. So it is `VALIDATION_FAILED` and a 422, with the message on the input.

Two constraints, two messages, recognized by constraint name, because they are
two different corrections and an administrator told only "that conflicts" is
left guessing which field to change. Both messages say *this municipality*: the
administrator has not chosen an illegal name or an illegal code, they have
chosen one their own municipality already uses — and, per the constraint
reasoning above, neither message could truthfully say more than that. A unique
violation the repository does not recognize is re-thrown untouched, so a
constraint added to the table without a message becomes a visible
`INTERNAL_ERROR` in the log rather than a wrong field quietly blamed.

A zod failure's own messages are *not* published this way. They are authored
against a schema rather than against a form and may quote the value that failed
them, which is resident data (§73); the paths go to the log and nothing else, as
they always did. And the client narrows the keys it receives through
`isBarangayField` before showing them, because a `fieldErrors` body arrives over
HTTP like any other untrusted input (CODING_STANDARDS 2.1).

**Deactivation is a status change with two directions and one home.** §47 and
CODING_STANDARDS 4.5 keep the row; Phase 6's residents will point at barangays
that no longer accept new records, and nothing here cascades in either
direction.

So the surface is `PUT /api/barangays/[id]/status` carrying the state, not a
`/deactivate` beside a `/reactivate` and not a `DELETE`. One route because it is
one decision with two values, and the reversibility §47 asks for would otherwise
live in whichever of the two routes was remembered. `DELETE` would name the
operation after the one thing it is defined not to do. The trail still tells the
directions apart: the module writes `barangay.deactivated` or
`barangay.reactivated` from the state requested, because "which units stopped
accepting records, and when" is a question §46's trail is asked directly.

A deactivated barangay stays on the roster, stays editable, and is refused only
a second move to the state it is already in — an audit row for a change that did
not happen is what §46's diff rules out. An `ARCHIVED` municipality, by
contrast, is at the end of its editable life: its details are what its history
is read against. A barangay's deactivation is about new records, not about the
row being frozen, so correcting the spelling of a unit that was merged away is
allowed and is exactly the tidying that follows a merge.

**The authority is the municipality's, not any barangay's.** §21.3's three
grants — `org:barangay:read`, `:create`, `:update` — are each paired with
`requireMunicipalityWideScope`, and this is the case that helper was written
for. A barangay is the *municipality's* record: the table carries no
`barangay_id`, and treating a row without one as everyone's row is the silent
match-everything CODING_STANDARDS 1.4 warns about. A barangay-scoped actor is
therefore refused on all four handlers however many grants they hold, because a
permission is only half of authorization (§22.1, CODING_STANDARDS 1.3).

Deactivation shares `org:barangay:update` rather than having a grant of its own,
because §21.3 declares no fourth barangay permission — it is a status change and
not a removal, and the audit event is what distinguishes it afterwards.

**The tenant predicate is on the writes, not only the reads.** Every function
in `src/modules/barangays/repository.ts` narrows by `tenantOwned` — including
the two `UPDATE`s, which also carry the row id. An `UPDATE … WHERE id = $1`
would be correct for exactly as long as ids stay unguessable and wrong the
moment one leaks. With the predicate, another municipality's barangay id matches
no row and is refused as an id naming nothing is, which is what §15 and
CODING_STANDARDS 7.2 require: the refusal must not confirm that the record
exists in another tenant.

And there is no parameter anywhere that could name a municipality —
`createBarangayInput` has no such field, the routes read none from the path or
the query string, and `insertBarangay` writes `context.municipalityId`. So
"creating a barangay in another municipality" is not a refusal this surface
makes; it is a request that cannot be expressed, and a caller who sends an id in
the body is simply served their own municipality.
