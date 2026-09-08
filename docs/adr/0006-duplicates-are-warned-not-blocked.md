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
