# A platform invitation names its municipality, and never takes one over

#68 builds the other half of §56.1: a platform administrator (§21.4) invites
somebody into a municipality they name, with the barangay chosen in the same
action. ADR-0017 built the municipal half and deliberately left this out, on the
grounds that "building it as a branch inside this form would put the boundary
§21.4 exists to keep inside an `if`". This is the decision record for building
it beside that form instead.

Everything ADR-0017 decided about the pending row — that the scope lives in a
table rather than in Clerk's metadata, that the row is keyed by Clerk's
invitation id, its lifecycle, and that the membership webhook remains the
mirror's only writer under ADR-0005's ordering rule — is reused unchanged. What
follows is only what is different.

## One difference, and it is the whole reason this is a second operation

A municipal administrator's invitation takes its municipality from the hostname
and can take it from nowhere else (§14, §20.1, CODING_STANDARDS 1.1). A platform
actor resolves to **no** tenant at all (§20.2), so the municipality is an input.

That single difference propagates further than it looks. `insertPendingInvitation`
and `requireScopableBarangay` both take a `TenantRequestContext` and read the
tenant off it; neither can be called by a platform request, and neither should
be made to. Assembling a `TenantRequestContext` out of an id a caller named
would be exactly the CODING_STANDARDS 1.1 breach the boundary exists to prevent
— a platform-scoped operation wearing a municipal administrator's context. So
each grew a platform variant that takes the municipality as an argument, beside
the ones the *webhook* already had for the same shape of reason.

What replaces the context is not weaker than it. `platformRoute` refuses any
request carrying a tenant or an organization before the §21.4 grant is even
asked about, and verifies `super_admin` against Clerk on the call rather than
reading a claim. `PlatformContext` is the only thing it hands a handler, and
nothing else constructs one — so the platform module's first argument is a proof
that the check ran (ADR-0002). Then the named id is resolved to a real,
unarchived, organization-backed, hostname-bearing municipality before anything
is sent: **an id is not an authorization** (§63, CODING_STANDARDS 1.6).

Both halves of §21.4's last sentence are therefore true by construction rather
than by a check inside the handler. `org:user:invite`, however privileged its
holder, cannot reach this surface — the request that carries it resolved to a
tenant, and is refused for that alone. And `super_admin` reaching this surface
acquires none of an organization's other powers, because it acquires no
organization: the context has no `permissions` field to consult.

## The municipality must have a hostname, not just an organization

The obvious three checks are that the municipality exists, is not archived, and
has a `clerk_org_id`. There is a fourth, and it is not on `municipalities` at
all.

`issueOrganizationInvitation` needs a `landingUrl`, and §56.1 requires it to be
the *tenant's own* `/sign-up` — the account has to be created on the hostname
that is the tenant, so the session it ends up with belongs to the municipality
that invited them. The hostname lives in `municipality_domains` and is assigned
separately, so a registered, organization-backed municipality can legitimately
have none yet. Inviting into one would produce a link to nowhere.

#65 already watched that failure from the other end: pointed at the wrong path,
the invitee landed on a page mounting no `<SignUp/>`, the ticket sat unread in
the address bar, the invitation stayed `pending`, and nothing on screen said
anything was wrong. So a municipality with no active, verified hostname is
refused, and each of the three refusals says **which** requirement is missing —
they are different operator actions to fix, and one message covering all three
would send somebody to the wrong screen.

That is a disclosure the municipal surface could not afford and this one can:
the actor holds §21.4's grant over every municipality, so the state of one is
nothing they may not already read from the register (§15,
CODING_STANDARDS 7.2 are about another *tenant's* records).

### The landing URL needs the platform request's scheme and port

`tenantOrigin` takes the scheme and the port from the request only while the
request arrived on that tenant's own hostname — a request served somewhere else
has no standing to say which port a tenant answers on. A platform-issued
invitation never matches, by construction.

Under that gate every platform-issued invitation would fall back to
`https://<tenant>` with no port, which is #65's dead link reproduced: locally,
`https://sanroque.localhost`, where nothing listens and no TLS is spoken. So
there is a platform variant which takes them unguarded. The scheme and the port
are properties of the *deployment* rather than of either hostname — a tenant's
subdomain and the platform's own hostname are one origin's host with a different
label, behind one proxy — and the host in the answer is still composed from the
verified `municipality_domains` row, never echoed from a header. The residual
exposure is that a forged `Host` could bend the port; only a `super_admin`
reaches the function, and the only link they could bend is one on an invitation
they are sending themselves.

## A live municipal invitation is refused, never superseded

`insertPendingInvitation` deletes a superseded live row for the same address
before inserting, and that delete is correct where it is. Reaching it means
Clerk holds no pending invitation for the address, so a live row describes an
invitation Clerk no longer has — one revoked in the dashboard whose
`organizationInvitation.revoked` never arrived — and failing on it would turn a
legitimate re-invite into a 500 on an invitation that was actually sent.

Across surfaces the same leniency means something else entirely: **a platform
invite for an address a municipal administrator has already invited would
silently retire that administrator's recorded scope.** Their own screen would
then explain an access nobody there chose.

So the platform path refuses, and there is no override flag on it. Clearing an
outstanding invitation stays the municipality's action, or a revoke in Clerk,
which ADR-0017's lifecycle already retires. Three consequences:

- The refusal is table-side. The municipal route's `hasPendingInvitation` reads
  *Clerk's* pending list, which says nothing about a scope recorded here. Both
  checks run on this path, because they answer different questions.
- The platform insert omits the delete, so
  `pending_invitations_live_address_key` refuses the write. That makes the
  refusal a guarantee against the constraint rather than the outcome of a prior
  read — the same relationship `createBarangay` has with its own (ADR-0015).
  The read still runs, because a constraint violation knows a row is there and
  cannot name when it lapses.
- It is a field-level refusal on the address (§85), not a 500 from the
  constraint.

The race the constraint closes has an honest cost, stated rather than hidden: by
the time it fires, Clerk has issued an invitation that cannot be un-sent. The
log names it so an operator can revoke it. Losing that race to a municipal
administrator is the right way round — the alternative is retiring the row this
refusal exists to protect.

## The platform actor gets its own column

`pending_invitations.invited_by` references `users.id`, and a platform actor has
no `users` row: they resolve to no tenant, and minting a mirror row for them
would invent the membership §16.2 says the webhook alone writes.

Three options were available. Attribute the invitation to the municipality —
rejected, because it hides the platform action exactly where it matters. Leave
both actor columns null and rely on `invited_by_role = super_admin` — rejected,
because the row would then say a platform administrator did this and could not
say which one. Write two audit rows, one per capacity — rejected, because §46
gets one row per event with the capacity on it, and two rows describing one
invitation would have to be de-duplicated by every reader.

So: a nullable `invited_by_platform_actor` holding Clerk's own `user_…`, with
`invited_by` null and `invited_by_role` `super_admin`. The row then carries all
three facts — that it was platform-initiated, which actor, and that no municipal
user did it. That is what the *webhook* needs when it writes a dropped-scope
audit row with no session behind it, which is the whole reason those columns are
on the table.

The constraint is mutual exclusion rather than "exactly one", and the difference
is `invited_by`'s own `set null`: a departed administrator's row may be removed
while an invitation they sent is outstanding, which legitimately leaves a
municipal row with neither column set. Requiring one would turn that deletion
into a constraint violation, and the capacity survives anyway on
`invited_by_role`.

The migration is additive and nullable, so there is no backfill: existing rows
are municipal by construction.

**A municipality's own trail will show a dropped scope attributed to a platform
administrator.** That is deliberate and is the honest answer. The audit row's
`actor_id` is null, its `actor_role` is `super_admin`, and the actor's Clerk id
is in the values — so §56's list still joins on `(municipality_id,
clerk_user_id)` and the explanation still reaches the screen, with an author
rather than without one.

## What is not here

**Clerk's five-membership free-tier cap is #60's, not this ticket's.** A
platform surface that can invite into any municipality can hit that ceiling in a
municipality nobody is watching. The dev instance is not capped, this screen
pre-flights no count and displays none, and a cap hit surfaces as the Clerk
error it is. If operators find that too late a place to learn it, that is a
follow-up against #60.

**There is no platform-side listing of outstanding invitations.** The refusal
above names the outstanding one when it meets it, which is where the question
actually gets asked. A register of every municipality's pending invitations is a
screen somebody should ask for before it is built.
