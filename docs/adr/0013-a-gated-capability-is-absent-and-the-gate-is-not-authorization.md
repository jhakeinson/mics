# A gated capability is absent, and the gate sits beside authorization rather than inside it

§33 draws one line and CODING_STANDARDS 1.5 restates it: a flag decides whether
a capability exists for a municipality, a permission decides whether this user
may invoke it. The line is easy to agree with and easy to lose, because both
checks end in a refusal and a single helper that did "check the permission and
the flag" would make them look like one question with two inputs. So the gate
is its own seam — `requireFeature` and `availableFeature` in
`src/modules/feature-flags/gate.ts` — and it takes no permission, returns
nothing a caller could mistake for one, and is called *after* the permission
check in §33's own order: authentication, authorization, feature availability,
business logic.

Two functions rather than one, because the two callers have different answers
to give. A route handler has none: it refuses. A surface does — it renders
something else, or nothing — so it gets the evaluation or `null` rather than a
boolean beside a separately-fetched configuration, which is what makes "off,
with parameters" a state a page cannot spell. Both go through the accessor, so
what makes a capability *absent* rather than broken is that the endpoint and the
surface reach the same verdict from the same evaluation of the same flag for the
tenant the hostname resolved to.

A refused endpoint answers `FEATURE_DISABLED`, which is a 404 whose message is
`NOT_FOUND`'s word for word (`src/lib/errors/codes.ts`). The status and the
wording are what somebody outside the tenant sees, and they must not let anyone
map another municipality's rollout by trying URLs (CODING_STANDARDS 7.2). The
*code* is deliberately distinct anyway: it is read by the tenant's own client,
so it can render "not available here" instead of an error. Which key refused
goes to the log alone.

Being precise about the disclosure this does *not* prevent, because the gate's
comments used to overclaim it: a member of the municipality can tell that their
own capability is on or off — from the code, and from the difference between a
404 and the reports page's own "you may not read this". That is not a leak in
this system's terms. `GET /api/feature-flags` already publishes every evaluated
flag to any member of the tenant, with no permission required, because the
answer is about the caller's own request and §32 says the browser may have it.
What is protected is the *other* tenant's rollout and the existence of records
in it, and that is protected by the status and the wording being identical to
`NOT_FOUND`'s.

The page gates *before* it authorizes, which is the opposite of the handler's
order, and both are deliberate. The handler must never let a flag stand in for
a permission, so it authorizes first; its 403 for an actor holding neither is
the proof that switching the flag on granted nothing. A page is answering a
different question — is there a surface here at all — and the flag is what
decides that. A member of a municipality without the capability sees a page that
simply is not there, whatever permissions they hold, and an actor who has the
capability but not the permission is told they may not read it. Hiding either is
a UX decision; the route handler is the enforcement, independently, every time
(§63, CODING_STANDARDS 1.6).

Phase 4 ships no module of its own, so the seam is demonstrated on what already
exists: `GET /api/audit-logs` and `/api/audit-logs/[id]`, gated on
`advanced_reports` (`src/modules/reports/capability.ts`), and `/reports`, a
server-rendered surface that omits itself entirely when the capability is off.
The endpoint was authorized before this decision and stays exactly as
authorized — that is the point of demonstrating on an existing one rather than
on something new: the flag was added beside its permission check, not in place
of it. The consequence is accepted rather than worked around: the flag defaults
off (CODING_STANDARDS 5.2), so the audit trail is unavailable to a municipality
until §36's administration switches it on. Later phases point their own modules
at the same two functions, and when Phase 8 builds the audit history view and
Phase 10 the reports, the gate moves to whichever key §88 gives them. The seam
does not move.

(Phase 8 took the gate off the audit trail rather than moving it — ADR-0023, and
the accepted consequence in the paragraph above no longer holds: §46's trail is
ungated and answers to `org:audit:read` and the actor's scope alone. Nothing else
in this decision changed. `advanced_reports` still gates `/reports` and its
panel, and the route-handler demonstration moved to `duplicate_detection` and the
duplicate queue, which is still gated end to end.)

(Phase 10 built §53's reports on `/reports` and narrowed what `advanced_reports`
gates there — #127. The seam is unchanged and so is every rule above; what moved
is the *subject*. `/reports` was a placeholder holding one gated panel, so "the
capability is off" and "this page does not exist" were the same fact and the
route answered 404. It is now the reports index, and §53's reports are split:
the six that restate a figure §48's dashboard already shows are **core** and
need only `org:report:read`, and the four that are analysis over the
municipality's history or its record quality sit behind `advanced_reports`. The
split is declared in `src/modules/reports/contract.ts` as a closed tuple and a
`Record` indexed by it, so a report with no classification does not compile, and
`src/app/api/reports/authorize.ts` is the one place a tier becomes a flag.

Gating the whole index would have taken the core reports away from every tenant
the rollout has not reached, which is the opposite of what this decision asks
for. So `/reports` answers 200 for every tenant and the capability decides which
*sections* are on it — the advanced reports, and the recent-activity panel,
which #127 absorbed into the index rather than deleting precisely so
`tests/e2e/feature-flag-gating.spec.ts` keeps a flag-gated subject to browse.
"Absent rather than disabled" is unchanged and is still what that spec asserts:
no heading, no markup, and the read behind the section never made. A surface
that *is* wholly gated still answers 404 — §53's four advanced reports are each
one, refused by `reportPageAccess` in `src/app/reports/access.ts`, which is also
where the page-asks-the-flag-first order still lives.

The flag still grants nothing. `org:report:read` decides who may run any report,
core or advanced, and an actor without it is refused identically with the
capability on and off —
`tests/integration/reports-residents-by-barangay.test.ts` asserts both halves.)

The gated read is not cached. ADR-0004's scope key covers the tenant, the
actor's role, their permissions and their scope — not the capability's state —
so an entry written while the flag was on would outlive the write that turned it
off and keep answering for a surface that no longer exists. `/reports` therefore
reads with `no-store`, which is a cost paid on a summary panel rather than a
correctness question left open. (#127's report pages read with `no-store` too,
for a different reason that is written down where it applies: a core report
consults no flag, and what it is protecting is a figure somebody copies off the
screen being the register's at the moment it was asked for.)

Only evaluated values cross to the browser (§32). The one client component on
the surface receives the events and the number §28's configuration named for
this municipality, and nothing else: no key, no definition, no `enabled`, no
targeting, and nothing it could evaluate with. That is what makes §81
uninteresting rather than dangerous — a flag key set true in local storage has
no code path to reach, because none exists, and the markup for a capability a
municipality does not have was never sent.
