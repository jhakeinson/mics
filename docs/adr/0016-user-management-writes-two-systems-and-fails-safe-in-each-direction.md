# User management writes two systems, and fails safe in each direction

§56.1 states the difficulty in one sentence: "Role assignment happens in Clerk;
barangay assignment happens in MICS. The management screen should present both
as one operation even though two systems are written." §56.2 adds a second pair
— deactivation "sets `users.status` in MICS *and* revokes the Clerk organization
membership".

So §56's screen makes two-system writes, and one of the two systems has no
transaction. A Clerk role change cannot be rolled back, and neither can a
revoked membership. Everything below follows from that.

**MICS first, Clerk last — because only the MICS half can be undone.** Both
mutations in `src/modules/users/administration.ts` open one transaction (§84,
CODING_STANDARDS 4.2), write the mirror row, write the audit row, and only then
call Clerk. A Clerk failure therefore throws inside the open transaction and
takes the MICS half down with it, so the state afterwards is the state before:
no half-applied change, which is what the ticket asks of the assignment. The
reverse order — Clerk first — would leave a role changed in the system that
cannot roll back every time a MICS statement failed, which is exactly the
outcome being ruled out.

The window that remains is a commit that fails *after* Clerk took the role. It
is narrow by construction — the Clerk call is the last statement — and it is not
silent: the assignment tracks whether Clerk was written and reports, against
`role` and `barangayId`, that the role stands and the barangay did not save. The
mirror converges on the new role anyway, from the other direction, when the
`organizationMembership.updated` webhook lands (#58).

**Deactivation deliberately does not follow that order, and that is the
interesting decision.** `users.status` is the immediate authority on access
(§16.5, CODING_STANDARDS 1.8): session resolution reads it on every request, so
it is the half that actually closes the account, ahead of any token refresh. If
the deactivation were rolled back because Clerk could not be reached, a
compromised or departing account would stay open for as long as Clerk was
having a bad minute — which is the one outcome §56.2 exists to prevent.

So a deactivation commits the MICS half and attempts the revoke *after* the
commit. When the revoke fails, the response says so: `membershipApplied: false`
on a 200, with the screen showing a warning rather than a success. The status
code is 2xx on purpose. A 4xx or a 5xx would read as "nothing happened, try
again", and an administrator who believed that would believe a closed account
was still open. What did not happen is the convergence, and
`pnpm db:mirror:reconcile` (#62) is the repair; what did happen is the closure,
and it is complete.

Reactivation keeps the transactional order, because it *opens* access: a Clerk
failure rolls it back, so an account never reads as active in MICS while Clerk
holds no membership for it. The rule across all three, then, is not "one
order" but one property — **an opening change fails closed, and a closing
change stays closed.**

Reactivation uses `createOrganizationMembership` and not an invitation, which is
§56.2's "without a new invitation" taken literally: the Clerk user already
exists and already has credentials. It is idempotent, and has to be — a
deactivation whose revoke failed leaves Clerk still holding the membership, and
the reactivation of that very account must succeed rather than fail on a
membership that is already there.

**The mirror's ordering guard is bumped by our own writes.** `users.last_event_at`
is ADR-0005's guard: a membership event older than the column is ignored. Both
mutations stamp it, and each has its own reason. An assignment is the newest
assertion about the role there is, so stamping it stops an
`organizationMembership.updated` that was already in flight — carrying the *old*
role — from landing afterwards and undoing it. A deactivation's reason is
sharper: a stale `organizationMembership.created` still in flight from the
invitation would otherwise be newer than the row's old stamp and would *reopen*
the account. The guard only helps if the row it compares against has been
stamped.

**Every Clerk write is bounded, because two of them are made under locks.**
The assignment's role change and the reactivation's restore are the last
statement inside an open transaction, which by then holds `FOR UPDATE` on the
target row and on every active `municipal_admin` seat. With no ceiling, one
hanging request would hold those locks for as long as the socket stayed open,
and every other user-management write in the municipality would queue behind
it. So `clerk-memberships-write.ts` races each call against a timer.

The ceiling is generous rather than tight — an administrator is waiting on a
deliberate action, not a page load, and a timeout firing on an ordinary slow
minute would roll back changes that would have succeeded. What it rules out is
the unbounded case. A timeout is reported as a failure, which is the safe
reading; Clerk may still apply the write it did not answer for in time, and
that is the same state a commit failure leaves and the same thing repairs it.
`Promise.race` and not an abort signal, because the backend client takes none
for these endpoints: what is bounded is how long we wait, which is what the
locks are about.

**A barangay is refused rather than stored when it would mean nothing.** §22.1
is why the mirror exists: Clerk carries the role, MICS carries the barangay.
Three rules follow, and all three are checked against rows rather than against
the request. A barangay on a municipality-wide role narrows nothing, so it is
refused — the role already reaches every barangay. A barangay id must name one
of the *hostname's* municipality's barangays, looked up through the barangays
repository so the predicate is the same one that screen is built on; another
municipality's id matches no row and is refused identically to an id naming
nothing (§15, CODING_STANDARDS 7.2). And a deactivated barangay accepts no
records (§47), so nobody is assigned to one.

Clearing the assignment is a value the contract accepts rather than an omission,
because §56.1 makes it meaningful in both directions: assigning a barangay is
what turns an unscoped member into a working one, and clearing it returns them
to no access (CODING_STANDARDS 1.4). Both halves of the assignment are
therefore required fields — a patch naming one would make the screen decide
whether an unsent barangay meant *leave it* or *clear it*, and §56.1's point is
that there is one answer to give.

**The read is scoped by the actor, and the writes are the municipality's.**
§21.3 grants `org:user:read` to `barangay_admin` as well as to
`municipal_admin`, so the list read pairs the permission with `requireScope`
and the repository narrows through `actorScoped`: a municipal administrator sees
the municipality's staff and a barangay administrator sees their own barangay's,
in the query rather than in the page. A row with no barangay belongs to the
municipality and not to any barangay, so it is not a barangay-scoped actor's to
see.

The two writes pair their grants with `requireMunicipalityWideScope`. Membership
is the municipality's to grant (§56), so a barangay-scoped actor is refused by
the scope check as well as by the permission — either alone would be one check,
and CODING_STANDARDS 1.3 asks for both. Filtering, sorting and pagination all
happen in the query (CODING_STANDARDS 4.7) and their state lives in the URL
(6.5), which is what makes a filtered view linkable and a reload the same view.

**The last `municipal_admin` seat is guarded, and the guard is about the seat
rather than about the actor.** A municipality with no active administrator has
nobody who can invite one: `org:user:invite` belongs to that role alone (§21.3),
and the platform's super administrator is deliberately not a member of any
tenant (§21.4, §20.2). Emptying the seat therefore needs an operator with
database credentials to undo, so it is refused.

The acceptance criteria name self-deactivation. Guarding the *seat* covers that
and two more routes to the same hole — deactivating the last of one's
colleagues, and demoting them — which a self-check would miss. The seats are
counted under `SELECT … FOR UPDATE` and locked before the target row, in both
mutations and unconditionally: two administrators acting at the same moment
would otherwise both count two seats and both proceed, and locking the seats
first is what gives the two transactions a consistent lock order rather than a
deadlock.

**A membership is not created here, and no name is shown.** Users arrive by
Clerk organization invitation (§56.1) and the webhook mirrors them, so nothing
on this surface writes `clerk_user_id`, `clerk_org_id` or `municipality_id`, and
no function has a parameter that could. The mirror holds no name or email
either — §16.2 mirrors what Clerk asserts about a *membership*, and the person's
own record is Clerk's — so §56's "User" column shows the account identifier.
Putting a name there would mean reading Clerk per row on a screen whose whole
reason for existing (§16.2) is that filtering, sorting and pagination over that
API are impractical at this scale.

`src/modules/users/clerk-memberships-write.ts` is the one file that makes these
writes, and it is on `tests/unit/clerk-sdk-boundary.test.ts`'s pinned list for
that reason: it is the first entry that changes Clerk's mind about a user rather
than reading it, so "what can take somebody's access away" is one file a diff
shows. It is kept apart from the read seam beside it because the two resolve
their client differently — the reconciliation's reader runs outside a request
and takes its key from `serverEnv()`, and these are request-time and use the
Next SDK's request-scoped `clerkClient()`.
