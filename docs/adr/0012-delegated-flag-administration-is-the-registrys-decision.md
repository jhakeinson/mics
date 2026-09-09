# Delegated flag administration is the registry's decision, and refuses in one voice

§36 says two things about a municipal administrator: they "may optionally be
allowed to control selected municipality-level features", and "not all flags
should be exposed" to them. The question a delegated surface has to answer is
therefore *which* flags — and the answer is not the route's to hold.

**Delegability is a field on the flag definition, read at every call.**
`@/lib/feature-flags/registry` already declared it for #51's rollout view;
`delegableFeatureFlagKeys()` and `isDelegableFeatureFlag()` derive both the
delegated read and the delegated write from that one field, and neither the
route, the payload nor the contract names a key. The alternative — a list of
delegable keys beside the delegated route, or a role check at the call site —
would put §36's line in two places and let a capability be readable without
being writable, or the reverse. It also fixes what "making a flag delegable"
costs: one field in the definition, proven by
`tests/integration/delegated-feature-flag-administration.test.ts`, which flips
the field at runtime and finds the flag both visible and writable with nothing
else touched.

**A platform-controlled flag and a key nobody declared get the same refusal.**
`NOT_FOUND`, identical body, from one predicate rather than two checks. The
delegated surface's resources *are* the delegable flags, so the code is right on
its own terms — but the reason it is one refusal is CODING_STANDARDS 7.2: a
caller who could tell `new_dashboard` from `nwe_dashbaord` would be reading the
platform's roadmap off the error contract. The refused key goes to the log,
where an operator can see it, and `AppError`'s detail never reaches a caller.
The permission is checked before the key is looked at, for the same reason: an
actor who may not configure flags is refused whatever they named, so the refusal
cannot be used to probe the key set either.

**The delegated body is one field.** `enabled`, and not the platform
contract's four.

*No `environment`*: §30 gives it one trustworthy origin, server configuration,
and the write reads `serverEnv()`. A municipal administrator configures the
deployment they are signed in to; the super administrator's contract requires
the field explicitly because §36 exists so that they can configure another.

*No `roles`*: §27's targeting is the platform's rollout plan (ADR-0009), and a
tenant narrowing its own staff out of a capability it had just adopted would
read as a broken feature rather than as a decision.

*No `config`*: §28's parameters are the feature's own contract, validated by
whichever module owns the key (CODING_STANDARDS 2.4), and no delegable
capability declares any yet. A field admitting arbitrary JSON that nothing reads
is a migration waiting to happen. What a tenant adopts is the capability.

**The tenant is the hostname's, so there is nothing to check.** There is no
municipality in the path, the body or the query string: `writeDelegatedFeatureFlag`
builds the row key from `context.municipalityId` and has no parameter that could
carry another (CODING_STANDARDS 1.1). So "writing another municipality's row" is
not a refusal this surface makes — it is a request that cannot be expressed, and
a caller who sends an id is simply served their own row, the way branding
already behaves. The delegated read's query carries the same tenant predicate,
plus the global rows §29 has it inherit.

#52 asks for a denial test for that case, and this is where the implementation
departs from the wording: there is no denial to test, because a stronger
property took its place. What the suite asserts instead is both halves of it —
a body, a query parameter and a spoofed `x-mics-municipality-id` naming another
municipality all leave that municipality's row untouched and write the caller's
own; and the request that *can* name another tenant, a member of one
municipality arriving on another's hostname, is refused outright by §20's
reconciliation with nothing written for either. A refusal keyed on an id in the
body would have been the weaker design: it would mean something read the id.

**The delegated read publishes `overridden` and `updatedAt` as well as the
value.** More than "the value resolved for that municipality", deliberately:
the caller is deciding whether to adopt a capability, and the difference
between "we chose this" and "the platform's default chose it for us" is the
decision they are making. Both are facts about their own municipality's row, so
neither discloses anything the tenant does not own — and without `overridden`
the surface could not tell an administrator whether their own adoption is what
is in force.

**Both halves of §36 commit through one transaction.**
`commitFeatureFlagWrite` is shared by the platform's write and the delegated
one, so a municipality's own row moves under the same lock and appends one of
the same four §37 events — `feature_flag.enabled` is greppable whoever turned
the capability on (§46, §84, CODING_STANDARDS 4.2, 5.3). What the two callers
decide for themselves is exactly what differs: which row they may name, and
what §46 records about the actor. A delegated change carries the actor's
organization role and their own municipality; a platform change carries §21.1's
platform role and, for an override, the tenant it was about.

**The delegated read queries the table rather than evaluating.** It is on
`tests/unit/feature-flag-boundary.test.ts`'s short list deliberately.
CODING_STANDARDS 5.1 is about *reading a flag* — "is this capability available
to me here" goes through the OpenFeature client so the storage can move (§24) —
and this is the configuration screen behind §29's layers: it has to say whether
the municipality carries a row of its own or inherits the platform's default,
which an evaluation deliberately does not answer. It also answers for the
municipality rather than for the actor, so §27's targeting is applied nowhere in
it, exactly as #51's rollout status does. `/api/feature-flags` remains the
surface that answers what *this* caller may use, and it still lists every
declared key: a flag being invisible to its tenant's administrator does not make
it invisible to the application.
