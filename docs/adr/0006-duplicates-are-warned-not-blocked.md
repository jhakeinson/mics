# Duplicates are scored and reviewed, never blocked by a constraint

§41 lists database constraints among the defences against duplicate residents,
and the obvious one — unique on municipality, barangay, normalized name and date
of birth — is deliberately absent. Namesakes sharing a birthday inside one
barangay are real, particularly with common Filipino name combinations, and a
constraint would make the honest record unregistrable and break any bulk import
of real data. Detection instead scores candidates, explains the reasons, and
routes them to review (§42, §43). The only hard uniqueness on a resident is
`resident_code` per municipality.

A confirmed merge keeps both rows: the survivor absorbs the chosen field values,
the other takes status `MERGED` with `merged_into_id` pointing at the survivor,
so old identifiers and audit history keep resolving (§44). The consequence to
remember is that a resident query must exclude `MERGED` as well as `ARCHIVED` —
a filter that omits it double-counts merged people in every report.

The registry's half of that was landed ahead of the merge itself (#91):
`residentInCirculation` in `src/db/schema/residents.ts` derives the exclusion
from the status column's own closed set, `residentLifecycle` in the residents
repository applies it to everything §50 lists, §51 searches, §52 filters and
§50 counts, and the partial index that total is answered from is built from the
same function so the two cannot drift apart.
`docs/runbooks/scale-proof.md` measures what drifting apart costs.

**The lookups by id are deliberately still not covered by it**, and #96
answered why rather than closing the gap. `residentById` — the read and the
locked read — excludes only the soft-deleted, so a `MERGED` row is *found* by
id, and that is the whole mechanism: `findResidentOrSurvivor` reads the record,
follows `merged_into_id` through as many merges as there have been, and answers
with the record in circulation today. `GET /api/residents/<id>` answers with the
survivor and the resident's page redirects to it, so an old resident code on a
form, an audit entry or a year-old bookmark still resolves to the person it was
always about. Every hop is the same scoped read, so a survivor outside the
caller's barangay is the same `NOT_FOUND` every other record they may not see
is (§22.1, §79).

What a merged record is *not* is a legal subject of an operation, and each
operation says so for itself rather than through a predicate that would answer
"no such resident": `editResident` and `archiveResident` refuse one with
`CONFLICT`, because the record the caller means is the survivor. §47's restore
needs no arm of its own — a merged row is not soft-deleted, so it is already
told it is not archived.

The merge itself is `mergeDuplicateCandidate` in `src/modules/duplicates/merge.ts`
(#96), and two things about it are decisions rather than mechanics. **The
survivor is chosen and never computed** — no tie-break on age or completeness,
and no default selection on the form — because the surviving `resident_code` is
the one already written on forms and read out over the phone, and only a person
knows which that is. And **the values are named by record rather than sent**: a
merge says "take the surname from this row", so there is nothing a caller can
put in the body that is not already in the register. A merge that carried
values would be an edit wearing §21.3's `org:duplicate:merge`.

`merged_into_id` carries a composite foreign key against
`(municipality_id, id)`, which is what makes "a merge cannot be attempted across
municipalities" a row the database refuses; and a check constraint holds the
pointer and the status together, so there is no such thing as a record merged
into nobody (§61, CODING_STANDARDS 1.2, 4.5).
