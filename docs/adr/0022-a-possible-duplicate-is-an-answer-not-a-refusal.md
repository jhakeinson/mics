# A possible duplicate is an answer, not a refusal

§45 puts duplicate detection between validating a registration and creating
it, and §43 says what the system does with what it finds: "assist rather than
blindly reject". #92 had to decide what that looks like on the wire, because
the two obvious shapes are both wrong.

`POST /api/residents` answers `200` with

```json
{ "data": { "outcome": "DUPLICATES_FOUND", "candidates": [ … ] } }
```

when §42's matching found something the clerk has not already dismissed, and
`201` with `{ "outcome": "REGISTERED", "resident": { … } }` when it saved. Both
are successes. Nothing is written on the first.

## Why not a refusal

A `409` is the tempting answer and it fails on the contract rather than on
taste. §85 fixes the error body as a code, a message, a correlation id and
field errors — there is nowhere in it for a list of records, and widening it
for one endpoint would make every caller's parser conditional on which
endpoint answered. The second problem is worse: §43's dialog needs the
existing record's name, date of birth, barangay and resident code *and* the
reasons each candidate matched, which is a payload rather than a message.

It is also not true. The request was well-formed, the actor was entitled to
make it, and the system processed it. What came back is a question only the
person with the resident in front of them can answer — open the existing
record, say it is a different person, or cancel. Reporting that as a failure
would make every duplicate warning look like a bug to a log, a metric and a
client's error boundary.

## Why not "save anyway and flag it"

The other shape is to always write the resident and raise the candidate for
review afterwards. §7's story 1 rules it out in its own words: the clerk wants
the warning *before* the record is saved, "so that I can resolve it while the
resident is in front of me". A warning that arrives in a queue next week
arrives after the only moment anyone can act on it, and it leaves the registry
holding the duplicate in the meantime.

## A detection that *fails* is a failure

The rule above is about matching that ran and found something. Matching that
did not run at all is the opposite case and gets the opposite answer: the
failure is logged at `error` and rethrown, the registration's transaction rolls
back with no resident, no audit row and no candidate rows, and the caller gets
§85's `INTERNAL_ERROR`.

#92 shipped the other choice — catch the failure in a savepoint, log it, return
no candidates and let the write commit — on §35's failsafe reasoning, that
matching is a warning about a record rather than a precondition for filing it.
That was reversed. Atomicity is only worth claiming if the matching is part of
what commits: a record written past a detection that never ran is a record
whose duplicate enters the registry unflagged, to be found months later by a
human, long after story 1's "while the resident is in front of me". A log line
nobody is watching is not a control, and an outage that stops registrations in
one municipality is loud and gets fixed.

None of this touches a tenant *without* `duplicate_detection`, which registers
as it did before #92 and runs no matching at all.
`src/modules/duplicates/detection.ts` carries the long form of the argument,
including the side that lost.

## Proceeding is an acknowledgement of named candidates

Re-submitting carries `acknowledgedDuplicates`: the ids of the candidates the
clerk was shown and judged to be other people. Not a `confirmed: true`.

The ids are untrusted input and can only ever *dismiss* a warning — they are
intersected with what detection finds on the submission that carries them, so
one naming another tenant's resident, a record that no longer matches, or
nothing at all takes no part in the answer (§14,
CODING_STANDARDS 1.1, 2.1).

What the echo buys is the window between the two submissions. A colleague one
desk over can register a matching resident while the dialog is open; a blanket
confirmation would save straight past a candidate nobody was ever shown, and
the warning would silently not have happened. Instead the registration is
answered with the candidates again, including the new one.

## Proceeding decides only a pair the actor owns both halves of

§42 makes the barangay a **signal and not a filter**, so detection is bounded
to the municipality and a registration can match a resident the clerk has no
`org:resident:read` scope over (§7's story 18). Two consequences, and they
point in different directions on purpose:

- **The candidate is returned in full**, with the same details as one in the
  actor's own barangay. A redacted warning is one nobody can act on: the clerk
  could neither judge it nor proceed honestly.
- **Proceeding does not decide it.** `NOT_DUPLICATE` is recorded only for a
  pair whose two records are both inside the actor's own barangay. A pair
  reaching outside it is written `PENDING`, with nobody's name on it, even
  though the clerk proceeded.

Neither barangay solely owns such a pair, which is the reasoning §21.3 already
gives for a municipal employee holding `org:duplicate:read` without
`org:duplicate:review`: they are the readers who *find* the cross-barangay
duplicate, and the barangay that owns the records decides it. It is also what
puts story 18's duplicate in front of the reader who can act on it, instead of
letting one barangay's clerk quietly settle a question about another
barangay's record.

## What this commits the later tickets to

#93 renders the `DUPLICATES_FOUND` arm as §43's dialog and sends
`acknowledgedDuplicates` back. #94 reaches the same
`detectDuplicates` with a subject that has an id, which is what turns on the
self-exclusion and the "already decided `NOT_DUPLICATE`" exclusion the create
path cannot exercise. #95 reads the `PENDING` rows this path leaves. #98
replaces the compiled-in `DEFAULT_DUPLICATE_SCORING` with a resolved one at
the single seam every scorer and every detection already takes it as a
parameter through.

`src/modules/duplicates/configuration.ts` is where §42's initial weights and
the threshold are argued; ADR-0006 is why there is still no hard uniqueness on
the name, date of birth and barangay; ADR-0007 is why detection reads the same
normalized name §51's search does.
