# MICS

Multi-tenant municipal information platform: barangays maintain resident
records, municipal staff consolidate across them, one tenant per Philippine
municipality or city.

## Language

`docs/prds/MVP-PRD.md` §91 fixes the platform vocabulary — **tenant**,
**domain**, **branding**, **scope hierarchy**, **permission**, **scope**,
**feature flag**, **resident**, **audit**, **module** — and §16 fixes
**Organization** as the Clerk object, never the municipality-barangay
hierarchy. Those definitions are not restated here.

Terms below are ones the PRD leaves open.

**Resident Code**:
The human-readable, immutable identifier for a resident, unique within a
municipality (`RES-000123`). A display identity only — relationships reference
the resident's UUID.
_Avoid_: Resident number, resident ID (ambiguous with the primary key)

**Request Context**:
The tenant, actor and scope resolved once for an incoming request, and the
authority all three are read from thereafter.
_Avoid_: Session (that is Clerk's), tenant context (omits the actor)

**Duplicate Candidate**:
A pair of resident records the system believes may be the same person, with a
similarity score and the reasons behind it, awaiting a human decision.
_Avoid_: Duplicate (a candidate is not yet one), match

**Duplicate Scoring Configuration**:
§42's tunable numbers for one municipality — the score at or above which a pair
is raised, the trigram floor the name signal fires at, and what each signal is
worth — resolved from the municipality's own `system_settings` rows, the
platform default rows behind them, and the numbers compiled into the
application behind those. Per value rather than per set: a municipality that
moved only its cutoff keeps every inherited weight. Resolved once per detection
run and handed to a scorer that reads no setting itself.
_Avoid_: Weights (names only part of it), tuning, matching rules, algorithm

**Survivor**:
The resident record retained as authoritative when a duplicate candidate is
merged. Chosen by the administrator and never computed — it keeps its own
resident code, which is what is already written on forms. The other record
persists with status `MERGED`, pointing at the survivor, and its id still
resolves there.
_Avoid_: Master, primary, winner

**Barangay**:
The smallest Philippine administrative unit, and the unit of scope within a
tenant. Barangays maintain their own resident records.
_Avoid_: Village, district, zone

**Normalized Name**:
The comparison form of a resident's name — unaccented, punctuation-free,
lowercased, tokens sorted. The single form both search and duplicate detection
compare against.
_Avoid_: Slug, canonical name, search key

**Derived Classification**:
§40's four readings of a resident — age, **age group**, minor status, senior
citizen status — computed from `date_of_birth` at the moment of a read and
stored nowhere. Not entered by anybody and not a column: a birthday and a
threshold change would each make a stored value wrong, and the second would
make it wrong for a whole tenant at once (ADR-0020).
_Avoid_: Age flag, classification field, computed column, status (that is
§47's lifecycle)

**Age Group**:
Which of `MINOR`, `ADULT` or `SENIOR` a resident's age falls in under their own
municipality's **classification thresholds**. A derivation, not a domain the
database constrains — there is no enum and no column. "Senior citizen" is the
word a person reads, because that is the term Philippine law and the discount
counter use.
_Avoid_: Age bracket, age band, category, cohort

**Classification Thresholds**:
The pair of ages §40 makes configurable — the oldest age still a minor and the
youngest already a senior citizen — resolved for one municipality from its own
`system_settings` row, the platform default row behind it, and the environment
behind that (ADR-0020). One municipality's are not another's, which is what a
stored classification could not survive.
_Avoid_: Age limits, cut-offs, config (says nothing about whose)

**Classification Basis**:
The thresholds that apply plus the calendar day a derivation is read against,
resolved **once per request** and applied to every row of it. What keeps a page
of residents from becoming a page of queries, and what keeps a list rendered
across midnight from showing two answers to one resident's age. An aggregate
applies one the same way and never row by row: §48's age-group figures compile
the basis into three ranges of dates of birth and count them in the database
(§52's filter is the same translation), so the figure, the list it opens and the
group on a resident's own page are three readings of one basis.
_Avoid_: Settings, context (that is the **request context**), options

**Role Permission Matrix**:
Which of §21.3's permissions each of §21.2's four organization roles holds.
Declared in `@/lib/authorization/role-matrix`, and the Clerk instance is
reconciled to it rather than being the authority for it (ADR-0014). Answers
only *may this role act at all*; the rows it may act on are its **scope**.
_Avoid_: Role definition, permission set, ACL, role hierarchy

**Platform Scope**:
The reach of `super_admin`: operations that belong to the platform rather than
to any one tenant (PRD §21.4). Verified against Clerk user metadata on every
call, and never satisfied by an organization permission however privileged.
_Avoid_: Global scope, admin scope (a municipal admin is an admin too),
super scope

**Role Targeting**:
The optional third layer of §29's resolution — the list of roles a flag is on
for inside a municipality that has it on. Stored under the reserved `roles` key
of the flag's `config`, and it only ever narrows: it can turn a municipality's
`true` into `false`, never the reverse (ADR-0009). Not an authorization check
(§33).
_Avoid_: Role permission, flag permission, role gate

**Evaluation Layer**:
Which of §29's layers answered an evaluation — the registry default, the global
row, the municipality override, or role targeting. Reported alongside the value
so a surprising answer names its cause, and what §36's rollout status is built
from.
_Avoid_: Flag source, flag origin, precedence level

**Staleness Window**:
The delay between an administrator changing a flag and every instance
evaluating it the new way — at most one `FEATURE_FLAG_CACHE_TTL_MS`. Accepted
rather than eliminated, because a flag grants no permission (§33), so a
capability appearing or disappearing a TTL late is cosmetic (ADR-0010).
_Avoid_: Cache lag, propagation delay, invalidation window

**Capability Gate**:
The check that asks whether a capability exists for this request before
anything acts on it — one evaluation, two answers: a route handler refuses with
`FEATURE_DISABLED`, a surface omits itself (ADR-0013). It sits *after* the
permission check in a handler and grants nothing: a capability that is on is
still refused to an actor who may not invoke it (§33).
_Avoid_: Feature check as authorization, flag guard, feature permission

**Absent Capability**:
What a municipality without a capability is shown: no surface and a 404, never
a disabled control or an explanation. A user is never offered something that
would fail, and the refusal reads exactly as a page that does not exist, so the
platform's rollout cannot be mapped by trying URLs (§33, §63). Where the
capability gates part of a surface rather than the whole of it — a widget on a
dashboard the tenant does have — absence is that card never being rendered: no
heading, no skeleton, no zero. A zero is the answer this rules out most
specifically, because it is the one that reads as a finding rather than as a
capability nobody adopted.
_Avoid_: Disabled feature, hidden feature, greyed out

**Rollout Status**:
The answer to "which municipalities have this flag on", for one flag, across
every environment at once (§36). Computed through the same layering an
evaluation resolves through, so it cannot claim a municipality is on while that
municipality's staff are told it is off — with one deliberate difference: it
*reports* role targeting rather than applying it, because there is no actor
whose role the last layer could be applied for.
_Avoid_: Flag matrix, enablement report, flag state (that is one row's)

**Delegable Flag**:
A flag whose definition lets a municipal administrator write it for their own
municipality (§36). A property of the flag in `@/lib/feature-flags/registry`,
read at every call, never a role check at a route — so opening a capability to
tenants is a registry change and nothing else. The flags that are not delegable
are *platform controlled*: absent from the delegated read for every role, and
refused there exactly as an undeclared key is (ADR-0012).
_Avoid_: Tenant flag, municipal flag, self-service flag, exposed flag

**Adoption**:
A municipality turning a delegable capability on or off for itself (§36) — one
row of §28's table at the municipality layer, written by the tenant's own
administrator rather than by the platform, and audited as any other flag change
is (§37). Distinct from a *rollout*, which is the platform's decision about
which tenants a capability reaches.
_Avoid_: Opt-in, subscription, tenant rollout, enablement

**Users Mirror**:
The `users` table — MICS's own copy of Clerk organization membership, plus the
`barangay_id` Clerk has no field for (§16.2, §22.1). A **read model**: it
answers *who are this tenant's users*, *which barangay is this one scoped to*,
*what role did this actor hold at the time* and *is this account still active*
(§56.2), and it is never consulted for a permission decision, which comes from
the session claims (§16.1). Session resolution reads the current actor's own
rows once per request, which is where a `Request Context` gets its `actorId`,
its `actorRole` and its barangay scope.

Its writers are the membership webhook, the mirror reconciliation
(`pnpm db:mirror:reconcile`, #62) and §56's management surface — which writes
the two columns that are MICS's own, `barangay_id` (§22.1) and `status`
(§56.2), and mirrors the role it has just asked Clerk to change.
_Avoid_: User table (understates that it is a copy), user cache, member
directory

**Membership Delivery**:
One Svix call from Clerk carrying one `organizationMembership.*` event. The
*delivery* is what is made idempotent — its `svix-id` is the ledger's key —
while the *event* is what is ordered, by Clerk's own `updated_at`. Delivery is
at-least-once and unordered, so the two hazards have two separate answers
(ADR-0005).
_Avoid_: Webhook (ambiguous between the endpoint, the delivery and the event),
message

**Webhook Ledger**:
`processed_webhook_events`, the record of which Svix message ids have been
applied. Claimed in the same transaction as the mirror write, so a redelivery
finds the id present and does nothing, and a failed write leaves no id behind
to suppress the retry (§84).
_Avoid_: Idempotency table, dedupe table, event log (that is the audit trail)

**Organization Invitation**:
The only way a person comes to exist in MICS (§56.1). A municipal
administrator holding `org:user:invite` asks Clerk to invite an email address
to the municipality's Organization with one of §21.2's roles; the invitee sets
their own credentials, and the membership webhook writes their mirror row when
they accept. Clerk's *application* invitation is a different object — it
invites somebody to the instance rather than to an Organization — and MICS
issues none. The administrator may choose the invitee's barangay in the same
action for a barangay-level role (#66, ADR-0017); it is recorded as a Pending
Invitation and applied when the membership arrives. Two properties are
load-bearing: the accept link never leaves the server, so the invitee is the one
who joins; and a member whose scope was **not** chosen — or whose chosen
barangay was deactivated in the meantime — arrives with a role and no barangay,
which is an absent scope and therefore no access (CODING_STANDARDS 1.4).
_Avoid_: User creation (MICS creates none), account, signup, membership (that
is what an accepted invitation becomes)

**Hostname Claim**:
A `municipality_domains` row a municipality wrote for a hostname it does not yet
answer on — registered, unverified, serving nothing. A request arriving on it
meets the neutral 404 an unknown hostname meets, because tenant resolution reads
`is_verified AND is_active` and a claim satisfies neither (§8.3, #137). It
becomes a domain when DNS proves the zone is the municipality's. The one
hostname that is *not* first a claim is a subdomain of the platform's own root
domain: the platform owns that zone, so a municipality self-serving one is
written verified and serving and resolves at once.
_Avoid_: Pending domain (the row's status is one of several pending states),
unverified domain (it is not a domain yet), custom domain (that is the kind, not
the state)

**Domain Status**:
`municipality_domains.status`, where a hostname is in onboarding —
`PENDING_VERIFICATION`, `VERIFIED`, `ACTIVE` — in the vocabulary a screen and an
operator use. **It is not what tenant resolution reads**: `is_verified` and
`is_active` have been the only gate since Phase 2 and remain it, and the status
is written in the same transaction as the booleans it describes, agreeing with
them by construction (`DOMAIN_STATUS_BOOLEANS`). A third column in the resolver's
predicate would be a third thing that has to be right for a claim not to become
an access path.
_Avoid_: Domain state (drifts into the booleans), lifecycle stage, verification
status (the retry columns are that)

**Verification Check**:
One server-side DNS lookup of `_vercel.<hostname>`, compared against the
domain's own token — the whole proof that a municipality controls the zone its
hostname sits in (§8.3, #138). A hostname is never accepted on the strength of
an HTTP request reaching it or of where it points; the TXT record is the only
proof. A check that finds the token moves the claim to `VERIFIED` and stamps
`verified_at`; one that does not leaves the row exactly where it was, with a
reason recorded, and writes **no activation** — proving a domain and turning it
on are two acts, and only the second makes a hostname resolve.

It is bounded by a **minimum interval** per domain
(`MINIMUM_VERIFICATION_INTERVAL_MS`): a second check inside that window returns
the stored result and performs no lookup, so the control an administrator
presses cannot drive the resolver. The interval reads
`verification_checked_at`, which is the same column the scheduled re-check's
backoff uses — one mechanism, not two.
_Avoid_: Domain validation (that is the claim rules, which are pure), DNS check
(too broad — nothing checks the `A` or `CNAME` record), ownership challenge

**Platform-Initiated Invitation**:
The same invitation, sent by a platform administrator into a municipality they
**name** (§21.4, ADR-0018; #68). One difference, and it is why this is a second
operation rather than a branch: a municipal administrator's invitation takes its
municipality from the hostname and can take it from nowhere else, and a platform
actor resolves to no tenant, so the municipality is an input — checked to exist,
be unarchived, have a Clerk Organization *and* have a hostname, because without
one the invitee has nowhere to land. It records its scope on the same Pending
Invitation row and is applied by the same webhook. It **refuses** an address the
municipality already has a live invitation for, rather than superseding it, and
the row names the platform actor in a column of its own — `invited_by` stays
null, because a platform actor has no mirror row (§20.2).
_Avoid_: Cross-tenant invite, impersonated invite (nobody acts as the
municipality), admin override

**Pending Invitation**:
`pending_invitations`, the scope chosen for somebody MICS has no row for yet —
the only thing in the schema that describes a person before they exist
(ADR-0017). Keyed by Clerk's invitation id, and never a source of truth about a
*user*: once the membership webhook has applied it, `users.barangay_id` is the
scope and the pending row is **spent**. It ends three ways — accepted, revoked,
expired — and an expired one scopes nobody because every read of the table is
bounded by its expiry. It records who chose the scope, because the audit row for
a *dropped* one is written by the webhook and has no session behind it: a
municipal administrator as `invited_by`, or a platform actor as
`invited_by_platform_actor`, never both (ADR-0018).
_Avoid_: Invited user (there is no user), draft membership, staged scope,
invitation queue (nothing is processed off it)

**Dropped Scope**:
What happens to a barangay chosen at invite time whose barangay was deactivated
before the invitation was accepted. The webhook refuses to apply it — an
inactive barangay is assignable nowhere else either (§47) — so the member
arrives unassigned, the reason is recorded on the pending row, and §56's list
shows a warning naming the barangay (ADR-0017). Not a failure: the outcome is
the correct one, and what is recorded is the explanation an administrator is
owed.
_Avoid_: Failed assignment (nothing was assigned), rejected scope, lost scope

**Scope Assignment**:
Setting a user's role and barangay as §56.1's one operation — the role in Clerk,
the barangay in MICS, presented to the administrator as a single action. It is
what turns a newly accepted member into a working one: until a barangay is
assigned, a barangay-scoped role resolves to no access rather than to all of it,
and clearing it returns them to none (§22.1, §56.1). Both halves are always
stated, so there is no reading under which an unsent barangay might mean *leave
it* (ADR-0016).
_Avoid_: Role change (names one half), barangay transfer, scope grant
(a scope is not a permission)

**Membership Revocation**:
The Clerk half of §56.2's deactivation. Distinct from the deactivation itself,
which is `users.status` and is what actually closes the account on the next
request (§16.5) — the revocation is the convergence, it is attempted after the
closure has committed, and its failure is reported rather than allowed to reopen
the account (ADR-0016).
_Avoid_: Deletion (nothing is deleted), removal, offboarding

**Widget**:
One §48 figure, end to end: a single aggregate, one endpoint that answers it,
and one server-rendered card with its own suspense boundary and error boundary.
§77 asks for reusable widgets and leaves the shape open; this is the shape. A
widget resolves independently — a slow one delays its own card and a failing one
replaces its own card's contents, while the page around it is already on screen.
It does not know which dashboard it is on: the aggregate is computed under
whatever scope the caller's context carries, which is what lets §49's barangay
dashboard reuse §48's widgets unchanged. A widget may still be *composed* onto
only one of them — the page decides that and the endpoint enforces it — but it
is never told which, and it holds no branch on the answer.
_Avoid_: Card (the frame a widget sits in, not the unit), tile, panel

**Purok**:
The unit below the barangay on a resident's address (§39), and the level a
barangay captain plans at. Free text and optional: the registry neither
normalizes it nor requires it, so the register holds several spellings of one
place and residents with none recorded at all.

Where it is **grouped** — §49's population-by-purok figure is the only place so
far — the rule is fixed and is exactly two operations: **trimmed and
case-folded, in SQL**. `San Roque`, `san roque` and ` San Roque ` are one purok.
Nothing further is applied: not accent folding, not abbreviation matching, and
deliberately not §42's trigram similarity, which exists to *propose* that two
records are one person for a human to decide (ADR-0007, ADR-0022). A grouping
nobody reviews has to be one a reader can predict, so `Purok 3` and
`Purok Tres` are two puroks.

A purok name is unique only **inside a barangay** — every barangay has a
`Purok 1` — so it is not a municipality-wide unit and no figure may fold it
across barangays. Residents with none recorded are a *stated group*, never a
silent omission: the puroks plus that group are the barangay's whole population.
_Avoid_: Sitio (the same field, and the label pairs them: "Purok / Sitio"),
zone, sub-barangay, village

