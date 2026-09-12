# A record's history is gated by reachability, not by each row's barangay

`GET /api/residents/[id]/history` (§46, §83; #105) answers with one record's
audit trail. It shipped reading that trail through `actorScoped` — the tenant
predicate narrowed by the actor's barangay — because every other read of
`audit_logs` does, and because CODING_STANDARDS 1.2 says a barangay-scoped
query carries `barangay_id`. That was wrong for this one query, and this is the
decision to change it: **`listEntityAuditLogs` applies `tenantOwned` plus the
entity, and no barangay predicate.**

## What the shipped reading did

§53's merge files its audit entry under the barangay the consolidation happened
in, and under **no** barangay when the two records were in different ones — a
consolidation reaching across two units belongs to the municipality and to
neither of them (`mergeBarangay` in `src/modules/duplicates/merge.ts`).
`actorScoped` reads a null `barangay_id` as municipality-level and hides it from
a barangay-scoped actor, deliberately and correctly (§22.1, and
`scopeAllowsBarangay` says the same thing about the same rows).

Put together, a barangay administrator reading **their own** resident's history
was not shown the merge that absorbed another person's record into it. #105's
acceptance criteria collided on exactly that case: every mutation appears in the
subject's history (AC3), and a barangay administrator reads their own barangay's
history and not another's (AC5).

## The decision

**Reachability gates a per-entity history.** Once a reader has been allowed to
open the record, they read that record's whole history — including the
municipality-level merge.

The barangay scope has not stopped applying; it applies one statement earlier
and to a different question. `/api/residents/[id]/history` resolves the subject
with `findResidentOrSurvivor`, which is `actorScoped` at every hop of a merge
chain, and answers `missingResident` when that comes back null —
indistinguishable from a resident that does not exist anywhere (§15, §79,
CODING_STANDARDS 7.2). **That resolution runs ahead of the trail read, not
beside it**, so a record outside the actor's scope never becomes an entity id at
all. Adding `barangay_id` to the trail query would gate nothing that resolution
has not gated already; it would only subtract entries from the history of a
record the reader has been admitted to.

Which is the argument for why the entry should be shown, stated the other way
round: a cross-barangay merge is the most consequential mutation a record can
undergo — it absorbed another person's record into this one — and withholding it
from the administrator accountable for that record defeats the question §46
exists to answer, asked by the reader §46 was written for. The analysis behind
the shipped reading was right about what `actorScoped` does. It was the wrong
predicate for this query rather than a rule to bend.

## What was rejected

**Widening the predicate itself.** An `actorScopedOrMunicipality` in
`src/db/tenant-scope.ts` would be available to every read of every
barangay-scoped table, and the property that makes this safe — a caller that
proved reachability first — is not expressible in that file. The one query that
has the property says so at its own call site instead, and that file is
unchanged.

**Changing the trail at large.** `listAuditLogs` (§46's municipality-wide
viewer) and `findAuditLog` keep `actorScoped` untouched. Their callers prove no
subject, so for them the query really is what decides which rows the reader
reaches.

**Filtering what the entry discloses.** #104 renders the diff through the
reader's permissions at serialisation (`renderAuditChanges`), and a second
filter here would be a rule about the same row in a second place.

## Consequences

**One query in the repository does not carry the barangay predicate**, which is
the exception CODING_STANDARDS 1.2 now names — and names so that a reviewer can
tell it from a lapse. It is load-bearing that the exception is attached to the
*caller's* proof and not to the table: the order of the two statements in the
route is part of the authorization, and a caller of `listEntityAuditLogs` that
has not resolved its subject under the actor's scope first would be a bug in
that caller. `tests/unit/entity-history-reachability.test.ts` pins that the
route is the only caller and that the resolution precedes the read.

**A barangay administrator learns the absorbed record's identity.** The merge
entry's diff names the withdrawn record by id and by resident code, and the
duplicate pair by id — the survivor's own field values are the rest of it, and
those the reader could already see. So a reader whose barangay received the
surviving record learns that a record with that code, in a barangay they cannot
open, was absorbed into theirs. That is not incidental to this decision; it is
what "another person's record was absorbed into this one" *means*, and an entry
that withheld it would name no subject and answer nothing. It is a disclosure of
an identifier within one municipality, to a reader who holds `org:audit:read`,
about a record whose absorption into theirs is a fact about their own register.
It does not reach the absorbed record's own field values, its own history, or
the record itself: `/api/residents/[id]` still answers that reader
`missingResident` for both ids.

**The same row is answered differently by two routes.** A barangay
administrator sees the cross-barangay merge in
`/api/residents/[id]/history` and is answered "no such entry" for the same row
by `/api/audit-logs/[id]`, which is still `actorScoped`. That is the decision
working rather than an inconsistency to iron out — the second route has no
subject to have proved anything about, so it can only fall back to the row's own
barangay — but it means the *route* is the authority for what a reader sees, and
neither answer may be read as a general statement about the row.

**§22.1 is unchanged.** A barangay administrator still cannot open another
barangay's resident, by its own id or by following a merge pointer into it, and
is answered exactly as they are answered about a resident that does not exist.
That is the half that must never silently widen, and it is the reason the first
half is safe; `tests/integration/resident-history.test.ts` pins both together,
on purpose, so neither can move without the other being read.
