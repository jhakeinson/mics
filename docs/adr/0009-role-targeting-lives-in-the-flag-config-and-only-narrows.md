# Role targeting lives inside the flag's config, and only ever narrows

§29 sets the resolution order — global default, municipality override, then
"optional role/user targeting" — but says nothing about where the third layer
is stored, and §28's table has no column for it. Two shapes were available: add
columns to `feature_flags`, or put targeting inside the `config` JSONB the row
already carries. It goes in `config`, under the reserved key `roles`, read and
written through `src/lib/feature-flags/targeting.ts`.

Columns lose. §27 lists four targeting dimensions — municipality, role, user,
environment — and two of them are already columns, so a `targeted_roles` column
is the first of a series, each arriving as a migration and each needing the
same "null means everybody" handling. The row already carries a JSON document
whose shape belongs to the flag, and targeting is part of how the flag is
configured for a tenant. The cost is real and is worth naming: `config` is
`unknown` to everything but the feature that owns the key, so `roles` is a name
a feature may not use for itself, and a malformed value cannot be caught by the
database. The parser therefore reads every malformed shape as *no targeting
configured* (CODING_STANDARDS 2.1) rather than throwing, and #51's
administration API validates the shape with zod on the way in.

Targeting only subtracts. A role list can turn a municipality's `true` into
`false`; it can never turn a `false` into `true`, and `resolveFeatureFlag` does
not consult it at all unless the layers above resolved to on. This is the
decision with teeth. Allowing it to widen would mean a capability could be
switched on by a nested JSON value that nobody reading the municipality's
`enabled` column would see, and §35's failsafe — an unresolvable flag is off —
would have a second, quieter way to be wrong. Narrowing-only also matches §27's
own example, which releases `household_registry` to a municipality's
administrators before its barangay staff: the municipality is on, and the
targeting says who inside it is in the rollout.

An actor with no role fails targeting whenever any is configured, and an empty
list targets nobody. Both are the reading CODING_STANDARDS 1.4 asks for — an
absent value is not a permissive one — and the empty list is how a capability
is staged before its first role is admitted.

None of this makes a flag an authorization check (§33, CODING_STANDARDS 1.5).
Role targeting decides whether a capability *exists* for this actor in this
tenant; whether they may invoke it is still their permission's answer, checked
by the endpoint behind the flag. The two are deliberately expressed in the same
vocabulary — Clerk's `org:*` role keys — because that is the vocabulary a rollout
is planned in, and the confusion is worth guarding against in review rather than
avoiding by inventing a second set of role names.
