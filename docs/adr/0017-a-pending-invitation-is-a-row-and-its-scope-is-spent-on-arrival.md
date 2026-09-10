# A pending invitation is a row, and its scope is spent on arrival

§56.1 leaves a gap that #66 closes. Today a colleague reaches a working account
in three steps across two people: an administrator invites them with a role, the
colleague accepts, and the administrator comes back and assigns a barangay. The
middle step is unavoidable — MICS creates no users, and the mirror row exists
only once the membership webhook has landed (#58, ADR-0005) — but the third is
not, and forgetting it leaves a member who can sign in and reach nothing.

So a municipal administrator now chooses the barangay in the same action as the
role. **This reverses a documented decision.** `inviteUserInput` had no barangay
field on purpose: "a barangay is assigned in MICS *after* the membership exists
(§56.1) ... inviting somebody straight into a scope would invent an assignment
nobody made". That reasoning was about *inventing* one — the invitation had
nobody's decision to record, so a scope on it would have been the form's own. An
administrator explicitly choosing a barangay is not an invention, so the
objection does not apply. The half of the comment that is still true, that there
is never a `municipality_id` on this contract, survives untouched: the
municipality is the hostname-resolved tenant and never something a caller names
(§14, CODING_STANDARDS 1.1).

What survives the reversal, and is not relaxed anywhere below, is §56.1's
guarantee: **a member whose scope was never chosen has no access, not all
access** (CODING_STANDARDS 1.4). Nothing here turns an absent barangay into a
default one.

## The scope lives in a table, not in Clerk's metadata

The obvious cheap answer is the invitation's `public_metadata` in Clerk. It is
less code, and it is refused.

A scope MICS enforces would then live outside MICS's own database, where it
cannot be listed, filtered, joined to the barangay it names, or audited without
a round trip — and where nothing stops it drifting from the barangay row it
points at. `pending_invitations` is honest about what it is, and it is the first
thing in the codebase that describes a person who does not exist yet.

The row is keyed by **Clerk's invitation id**, because that is the identity of
the thing being described: it is what §56's screen revokes by, what the audit
row records, and what `organizationInvitation.revoked` names. A surrogate key
would be a second identifier for one invitation.

It holds the municipality, the address, the role, the barangay, the actor and
**the role that actor held at the time**. The last two are not a duplicate of
the invitation's audit row: the audit row written by the *webhook*, when it
cannot apply a scope, has no session behind it, so the actor it names has to
come from somewhere, and this is that somewhere (§46).

It is **not a second source of truth about a user.** It describes an invitation.
Once the membership has arrived, `users.barangay_id` is the scope (§22.1) and
this row's only remaining job is to explain a scope that was dropped.

## The lifecycle, which is the part that is easy to skip

A table of pending invitations that only ever grows is a table that will
eventually name barangays that no longer exist and municipalities that were
archived. Three things end an invitation, and each has an answer.

**Accepted.** The membership webhook claims the row, applies what it can, and
sets `resolved_at`. Spent, not deleted: a row that recorded a *dropped* scope is
the only thing that can explain the member's unassigned state. The next prune
deletes it once there is nothing left to explain — which is when the member has
a barangay, whoever gave it to them. A member dropped a second time replaces
their own earlier explanation rather than adding one, because only the newest is
true and because two would violate the index §56's list joins through.

**Revoked.** `organizationInvitation.revoked` deletes the row. There will be no
member, so there is nobody to explain anything to and nothing for the scope to
be applied to. This is why the webhook is subscribed to an invitation event at
all; `organizationInvitation.accepted` is deliberately *not* one, because it
names the invitation without naming the user who accepted it, and the membership
event names both.

**Expired.** No write, and this is the important one: every read of the table is
bounded by `expires_at`, so an expired invitation scopes nobody however long the
row sits there. Deleting it is housekeeping rather than correctness, and it
happens in the next invitation's own transaction — the moment an administrator
sends one is the moment that municipality's outstanding invitations are being
thought about anyway. A cron for a handful of rows per municipality would be a
moving part with nothing to do.

A partial unique index on `(municipality_id, email_address) where resolved_at is
null` makes "one live invitation per address" a constraint rather than a
read-then-write. The route already refuses a second live invitation before
reaching Clerk (`hasPendingInvitation`, which exists because Clerk's own create
would silently revoke the first one); the index is what makes the refusal a
guarantee, and it is what makes the webhook's match a lookup rather than a
choice between candidate rows.

## The webhook applies it, and stays one writer

The membership webhook remains the mirror's only writer, under ADR-0005's
ordering rule. The pending invitation is read *before* the upsert, so the
barangay is written **by the same statement that writes the role** rather than by
a second writer racing it or a follow-up job reconciling after it.

Three details make that safe.

The match is on the municipality and the **address**, because that is all the
event carries: Clerk's membership payload names the organization and the member,
never the invitation they accepted. So `MembershipEvent` gained the member's
identifier — lowercased, and not mirrored anywhere, since §16.2 deliberately
holds no name or address.

The barangay is written through `coalesce(users.barangay_id, excluded.barangay_id)`
on the conflicting update. The insert carries the invited barangay; a row that
already exists keeps whatever it has. A reordered or redelivered arrival
therefore cannot move somebody who has since been reassigned, and Clerk still
cannot clear a scope it knows nothing about.

The row is spent **after** the upsert reports that it applied. A stale delivery —
one the ordering guard suppressed — leaves the invitation outstanding for the
event that is genuinely about the arrival.

## A barangay deactivated in between drops the scope, and says so

Maria is invited into Barangay San Roque on Monday. San Roque is deactivated on
Tuesday. Maria accepts on Wednesday.

An inactive barangay is assignable nowhere else in the system — `PATCH
/api/users/[id]` refuses one (§47) — so a webhook that wrote it anyway would make
an invitation a back door around that rule. It does not write it. Maria arrives
with `barangay_id = NULL` and is refused everywhere, which is correct (§56.1).

The problem is only that from the administrator's side this reads as "I gave her
a barangay and she still cannot see anything". So the reason is recorded on the
pending row, the audit trail gets a `user_invitation.scope_dropped` event
attributed to the administrator who chose the barangay, and §56's list renders
that member with a warning icon beside the unassigned state whose tooltip names
the barangay. One column, one icon, one tooltip: no banner, no notification, no
email, because the fact belongs beside the state it explains and the fix is the
button already in that row.

`dropped_reason` is an enum with one member rather than free text, because the
value reaches the screen as a sentence — a writer able to invent a reason would
be inventing one the screen has no words for. A barangay that is *deleted*
rather than deactivated takes the pending row's `barangay_id` with it (`set
null`), so it arrives as an invitation that named no barangay: indistinguishable
from one that never did, and the member is unassigned either way. Barangays are
deactivated rather than deleted (§55), so that is a corner rather than the case.

## What is not here

**Platform-initiated invitations are #68.** §21.4 keeps platform and
organization authority apart, and a platform administrator naming a municipality
is a genuinely different operation from a municipal administrator inviting a
colleague into the tenant the hostname already resolved. Building it as a branch
inside this form would put the boundary §21.4 exists to keep inside an `if`. It
reuses this table, which is why it is blocked on this work rather than merged
into it. It has since landed, and ADR-0018 records what it decided: the
municipality is named and resolved rather than assumed, a live municipal
invitation for the same address is refused rather than superseded, and the
platform actor gets a column of its own because it has no mirror row to be
`invited_by`.

**Clerk's five-membership free-tier cap is a noted risk, not code.** #60's
ceiling on the production instance gets easier to hit as invitations get easier
to send. Nothing here addresses it; it is recorded so the next person to meet it
knows it was foreseen.
