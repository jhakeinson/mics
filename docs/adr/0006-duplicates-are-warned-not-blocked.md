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

**The lookups by id are not covered by it and still exclude only the
soft-deleted** — `residentById` (the read and the locked read) and
`updateResident` in that repository. That is deliberate scope and not the rule
above being met: no row carries `MERGED` until the merge exists, and what
`/residents/<id>` should answer for an absorbed record is the merge's own
question — a redirect to the survivor rather than a `NOT_FOUND` is the likely
answer, and it belongs with #96 and #97, which own those paths.
