# The audit trail is ungated, and accountability is not a capability a tenant buys

§46 states the rule without a condition on it: every important mutation **must**
generate an audit event recording who, what, when, before and after. It does not
say "unless the tenant has bought reporting", and there is no reading of it under
which a municipality's own record of what its staff changed is an optional depth
of a feature. Writing the event and being unable to read it is the same failure
as not writing it, one indirection further away — the trail exists so somebody
can be answered with it. So `GET /api/audit-logs` and `/api/audit-logs/[id]`
require §21.3's `org:audit:read` and §22.1's scope, and nothing else
(`src/app/api/audit-logs/authorize.ts`).

That is a change. Phase 4 gated both routes on `advanced_reports`, and the reason
was good at the time and is recorded in ADR-0013: the phase shipped no module of
its own, #54 needed a real endpoint over the real provider over real rows to
prove the gating seam on, and the municipality's change history was the only
capability that existed end to end. ADR-0013 accepted the consequence in as many
words — the flag's safe default is `false` (CODING_STANDARDS 5.2), so the audit
trail was unavailable to a municipality until §36's administration switched a
reporting key on. What made that acceptable was that it was temporary: the same
paragraph says the gate moves when Phase 8 builds the history view. This is Phase
8, and the gate does not move to a different key — it comes off.

**Why not simply give the trail its own flag.** Because the question a flag
answers is *does this municipality have this capability*, and §36's delegated
administration makes that a decision somebody takes per tenant. There is no
tenant for whom the right answer is no. A capability whose flag must be on for
every municipality, forever, is not a capability; it is a switch that can only be
thrown wrongly — and thrown wrongly it disables exactly the surface an
investigation needs, for exactly the tenant somebody is investigating. The
platform has a mechanism for "this is on for everybody" and it is called not
having a flag.

**What this does not loosen.** Both of §63's requirements are unchanged and are
asserted directly, on pure data, in `tests/unit/audit-trail-is-ungated.test.ts`:
a barangay employee is refused for want of `org:audit:read`, which §21.3
withholds from that role alone, and a member with no data scope — a barangay role
with no barangay assigned yet (§56.1) — is refused for want of a scope,
CODING_STANDARDS 1.3's pairing intact. §61's tenant predicate is where it always
was, inside the repository. Removing the gate removed a fourth check that granted
nothing; it removed nothing from the three that refuse.

The authorizer became synchronous as a result, because the gate was the only
thing in it that read a row. That is not a side effect to hide: it is the house
shape for an ungated authorizer — `requireBrandingReader`, `requireUserReader`,
`requireSettingsReader` and `requireBarangayReader` are all synchronous, and the
`async` ones are exactly the gated ones. The type now says what the function does,
and a reader of `src/app/api/audit-logs/route.ts` can see there is no flag
without opening a second file.

**Where #54's proof lives now, and why the endpoint under it is incidental.**
ADR-0013's seam is the decision being protected, not this endpoint, and it is
demonstrated in two halves. The page-level half did not move at all:
`advanced_reports` still gates `/reports` and its recent-activity panel, which is
what that key was always about — §53's required reports are
"recently registered residents" and "recently modified residents" — and
`tests/e2e/feature-flag-gating.spec.ts` still browses a surface that is
genuinely absent for a municipality the flag is off for.

(Phase 10 narrowed that to the *panel* rather than the whole route — #127, and
ADR-0013 carries the amendment. `/reports` is now §53's reports index and its
core reports need no capability, so the route answers 200 with the flag off and
the panel is what is absent. The panel was kept on this route for exactly the
reason this paragraph gives: it is what that spec browses.) Phase 10's reports gate
on the same constant, which is now named `ADVANCED_REPORTS_FLAG` rather than
`AUDIT_HISTORY_FLAG`: the old name described the subject the gate was borrowed
for and would have outlived the borrowing.

The route-handler half moved to `duplicate_detection` and the duplicate queue
(`tests/integration/feature-flag-gating.test.ts`, over
`src/app/api/duplicates/`). The endpoint was chosen the way the audit trail was
chosen in Phase 4 and for the same reason — it was authorized before the gate
existed, so the flag sits visibly *beside* its permission check rather than in
place of it — and, as in Phase 4, it is incidental to what is being proved. What
is under test is §33's order: tenant, then permission, then scope, then
capability. The suite says so and names §44's own tests as the owner of the
queue's behaviour, so the next agent does not read it as duplicate-detection
coverage.

The move made the proof sharper rather than merely equivalent, which is the one
thing it was not obliged to do. `duplicate_detection` is one capability behind
three of §21.3's permissions, and the matrix deliberately splits them: a municipal
employee holds `org:duplicate:read` and not `org:duplicate:review`
(`src/lib/authorization/role-matrix.ts` argues why — they are §78's reader across
barangays, so they are the actor who *finds* a cross-barangay duplicate, while
judging it belongs to somebody accountable for the records). So with the
capability fully on for their municipality, the same actor on the same pair opens
the queue and is refused the judgement. "The flag grants nothing" is hard to
state more plainly than that, and `org:audit:read` — which every role but one
holds, over one surface — could not state it at all. Every refusal the suite
asserted before it moved it asserts still: the capability-off endpoint answering
`FEATURE_DISABLED` for one municipality while the other is untouched, a
municipality's own override beating the platform-wide row, the absent capability
taking the write with the read, no session refused ahead of everything, an actor
without the permission refused, an actor with no scope refused, a member of
another municipality refused as `NOT_FOUND`, the unauthorized actor refused
identically whether the capability is on or off, and §27's role targeting
narrowing the capability without touching the permission.

**The suites stop arranging for a flag in order to read a trail.**
`tests/integration/tenant-isolation.test.ts` and
`tests/integration/authorization-matrix.test.ts` each opened by switching
`advanced_reports` on platform-wide, with a comment explaining that the audit
trail was gated and that this file was about something else. Both are gone. That
is worth recording rather than filing as tidying: a fixture that has to enable a
capability before it can assert a property of tenancy is a fixture reporting that
the capability does not belong there, and the two suites now read the trail as an
authorized actor reaches it in production — with no flag enabled anywhere. Which
is also, exactly, the acceptance criterion this decision exists to satisfy.
