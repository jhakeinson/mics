# Configuring a setting is a permission, and §40's thresholds are the first

§40 says the classification thresholds "should be configurable", and ADR-0020
settled that they are `system_settings` rows read per municipality at read
time. #76 is the surface that writes them, and it could not be built: §21.3
declared twenty-seven permissions and none of them was about a setting. So the
first decision was not how to write the row but what authorizes writing it.

## §21.3 gains two keys, and the PRD is amended with them

`org:setting:read` and `org:setting:update` are added to §21.3 in
`docs/prds/MVP-PRD.md`, to `ORGANIZATION_PERMISSIONS` — the closed union a
route may check against — and to `src/lib/authorization/role-matrix.ts`. All
three, in one commit.

The PRD is the specification, so a permission the code checks and the
specification does not declare is a spec that has gone wrong rather than an
implementation detail. The precedent is `5068b7d`, which added
`municipality.user.invite` to §21.4 when Phase 5 needed it; this is the same
move one section up. ADR-0014 already made the repository the authority for
*which role holds what*; it did not make it the authority for *what exists*,
and this ADR does not either.

### The instance needs the two permission objects first

`pnpm clerk:roles:check` reported the amendment as two `PERMISSION_ABSENT`
blockers before it could report any drift, and that is the script working as
ADR-0014 designed it: provisioning the role and permission *objects* is §16.4's
job, done once per instance, and this script reconciles the edges between them
rather than creating either silently. The two were created on the `dev`
instance with the CLI, in the shape the other twenty-seven carry:

```bash
clerk api /organization_permissions --instance dev --yes -X POST \
  -d '{"name":"setting read","key":"org:setting:read","description":"MICS PRD 21.3"}'
```

`pnpm clerk:roles:apply` then granted exactly three edges —
`org:setting:read` and `org:setting:update` to `org:municipal_admin`,
`org:setting:read` to `org:municipal_employee` — and a second run of either
verb reports an empty plan. §Phase 12 owns doing the same to production; the
script still refuses every instance but `dev`.

## Why a permission and not a role check

The tempting shortcut is `context.actorRole === MUNICIPAL_ADMIN_ROLE` in the
handler. `MUNICIPAL_ADMIN_ROLE` is already a named constant in
`src/lib/auth/scope.ts`, the answer is the same today, and it needs no Clerk
reconciliation. It is still wrong, for three reasons that are all the same
reason:

- **CODING_STANDARDS 1.3 splits authorization in two.** The permission answers
  *may this actor do this at all*; the scope answers *to which rows*. A role
  comparison collapses them into one test that answers neither question
  honestly — it is a proxy for the permission that happens to be correct while
  exactly one role holds it.
- **The matrix stops being able to say it.** ADR-0014's whole argument is that
  a role gaining or losing an ability should be a reviewable line in a checked-in
  file and a `pnpm clerk:roles:check` away from the instance. A capability
  guarded by a role comparison is invisible to both: `rolesHolding` cannot
  report it, `tests/unit/role-matrix.test.ts` cannot pin it, and the drift
  report has nothing to compare.
- **The split the read needs would be unexpressible.** A municipal *employee*
  may read the thresholds and may not move them. With one role check there is
  one answer; with two permissions there are two grants, and the difference
  between them is a line in the matrix rather than a second branch in a
  handler.

That last one is the case that decided it, and it is not hypothetical.
Classification is derived and stored nowhere (ADR-0020), so a consolidator
looking at a Senior citizen has no column to check the derivation against —
the only way to see the number that produced it is to read the setting. §78's
municipal employee "reads every barangay, mutates none" extends naturally to
the configuration those reads are interpreted through.

## Who holds them

- **`org:municipal_admin`** holds both, by derivation. The role is defined as
  every organization permission §21.3 declares, so it acquired the two keys by
  their being declared, and `MUNICIPAL_ADMIN_PERMISSIONS` did not change.
- **`org:municipal_employee`** holds `org:setting:read` alone.
- **Neither barangay role holds either**, in neither direction. §40's
  thresholds are the whole municipality's policy — one pair of numbers, one
  tenant — and a barangay does not have a set of its own to configure. A
  barangay administrator is accountable for their unit (they archive, they
  merge duplicates, they read the trail) and this is not in it.

The scope check is `requireMunicipalityWideScope`, the same one branding and
delegated flag configuration use: a `system_settings` row carries a
`municipality_id` and no `barangay_id`, and treating a row without one as
everyone's row is the silent match-everything CODING_STANDARDS 1.4 warns
about. The permission and the scope both refuse a barangay administrator, and
each would on its own.

## The pair is written together, and the coherence rule is why

`PUT /api/settings/thresholds` takes both numbers and writes both rows.
`PATCH` was the obvious shape — branding is a patch, and §46 records a diff —
and it is the wrong one here, because the one rule this write adds is a
property of *two* values: `minorMaxAge` must be below `seniorMinAge`.

A patch naming one of them would have to validate it against whatever the
other happens to be in the database, which makes the refusal depend on a read
the caller never made and cannot see. Worse, the stored pair is not
necessarily coherent to begin with — the rows predate this validation, and
`classifyAge` is deliberately total against an overlapping pair — so a
one-field patch could be refused on the strength of a value the administrator
never chose. Taking both makes the check a property of the request, which is
where CODING_STANDARDS 2.4 wants validation, and the refusal names the field
that has to move.

The bound on each number on its own is not restated here either. It is
`classificationThresholdValue` in `src/modules/residents/classification.ts` —
the same schema the *read* path parses a stored row through — so a value the
write accepts and the read discards cannot exist. A municipality whose
configured policy silently did nothing would be the worst available outcome,
and it is the one a second copy of the rule eventually produces.

## Where the write lives

`src/modules/settings/repository.ts` gained the locked, tenant-scoped write —
generic, key-agnostic, predicate applied there and nowhere else. What a
threshold *is* stayed with the feature that owns the key:
`src/modules/residents/threshold-administration.ts` is the transaction, beside
`thresholds.ts`, which is the read. The settings module still interprets no
key, which is what lets each later phase add its own without touching it.

The tenant is the hostname-resolved one and there is no parameter anywhere on
the path that could name another — not in the body, not in a query string, not
in a route segment. An administrator who sends a `municipalityId` is not
refused by name; they are served their own municipality, exactly as branding
and delegated flags serve theirs (§14, §80, CODING_STANDARDS 1.1).

## A save is an adoption, and it is one way

Writing the pair creates the municipality's own rows for **both** keys, so
after any save — including one that changed neither number — the municipality
reads `source: MUNICIPALITY` and no longer inherits. A later change to §29's
platform default stops reaching it.

That is a real consequence and it is the right one, but it is worth saying out
loud because nothing on the way in announces it. The alternative would be to
detect "you saved the inherited values" and write no row, which would make the
save a no-op an administrator has no way to distinguish from a save that took
— and would leave them inheriting a number a future platform edit could move
underneath a policy they believe they have set. Between a surprising
inheritance and a surprising adoption, the adoption is the one the
administrator asked for by pressing the button. The page says which state each
number is in before and after, which is what `source` on the payload is for.

There is deliberately no way back through this surface. "Return to the
platform default" would be a delete, and it is not something §40 or #76 asks
for; the row is `pnpm db:seed`'s and an operator can remove a tenant's.

## What the audit row records

The before and after are the **resolved** thresholds, not the rows. Before the
first save a municipality has no rows of its own and reads the platform
default, so a diff against "no row" would record a change from nothing to 21 —
true about the table and useless about the policy. The trail says the
municipality moved from 17 to 21, which is what happened, and it says it
whether or not a row existed.

Making that true costs one thing, and it is the same thing `lockBranding`
costs: the transaction inserts the tenant's rows at their currently-effective
values before taking them under a write lock, because a lock cannot be held on
a row that is not there and two administrators saving for the first time at
once would otherwise both insert. The seeded value is never a decision anybody
made — it is the value already in effect, and it is overwritten in the same
transaction or rolled back with it.
