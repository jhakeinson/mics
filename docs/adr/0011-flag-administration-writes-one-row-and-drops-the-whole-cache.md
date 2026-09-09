# Flag administration writes one row, and a write drops the whole cache

§36 asks for six things a super administrator does — a global default, a
municipality override, per-environment values, role targeting, JSON
configuration, and turning a capability off — and it would be natural to read
that as six operations. It is one: §28 stores all six in a single row, and
which row is settled by the three columns its unique constraint names. So the
API is two routes, `PUT /api/platform/feature-flags/[key]` for the platform-wide
default and `PUT …/municipalities/[municipalityId]` for a tenant's override,
both taking the same body, and one module function behind them
(`writeFeatureFlag`). Six write paths would have been six transactions, six
audit call sites, and six chances for one of them to forget the audit row that
§37 requires of all of them.

The body keeps `enabled`, `config` and `roles` apart even though the last two
share one JSONB column. That is ADR-0009's storage decision surfacing at the
boundary rather than leaking through it. §27's targeting is the platform's
rollout plan and a feature's `config` is the feature's own parameters; a caller
made to hand-assemble `{ "roles": [...] }` inside `config` could write a
malformed list that `parseRoleTargeting` would then silently read as *no
targeting*, which is the one misreading that widens a rollout. Keeping them
apart also fixes the merge semantics: rewriting a feature's parameters leaves
the targeting where it was, rewriting the targeting leaves the parameters
alone, and a `config` of `null` clears the parameters without undoing a rollout
decision. The contract refuses `roles` inside `config` outright, so there are
never two ways to say one thing.

A write drops every entry in the process's flag cache rather than the entry it
touched. Computing which entries a write invalidates means reimplementing §29's
inheritance — a global default is inherited by every tenant that has no
override, so the honest answer is usually "all of them" — and a second copy of
the layering, kept in step by hope, is worse than a dropped cache. Writes are
an administrator's occasional act and a dropped entry costs one query. The
counters survive the drop, because they are the process's since it started
(§35) and an operator watching the hit rate should not see a toggle look like a
restart. This is what makes the writing instance's own next evaluation correct;
every other instance is stale for at most one TTL, which ADR-0010 already
accepts.

The audit row diffs the three dimensions the administrator writes, not the two
columns they land in — so a change to §27's targeting reads as
`changedFields: ["roles"]` rather than as a `config` that moved for reasons the
trail does not say. §46 asks the trail to name what changed, and "the column"
is not what changed.

§37 spells its events `FEATURE_FLAG_UPDATED`; the stored `action` is
`feature_flag.updated`. The constants carry the PRD's names and the values
carry the `entity.action` spelling the trail already uses for
`municipality.created`, which `src/modules/audit/writer.ts` documents. One
convention in one column is worth more than a literal match: a reader greps
`audit_logs.action` across every phase, and two spellings in it would be two
greps forever.

The audit row names the tenant the change was about. `audit_logs.municipality_id`
is null for a global default, which belongs to no tenant, and carries the
municipality for an override — §37's own example is "Municipality: San Roque" —
so a trail read per tenant finds the rollout decisions made about it. The
`action` is the transition rather than the route: `feature_flag.enabled` and
`feature_flag.disabled` are what an operator greps for when a capability
appeared somewhere it should not have, and it must not matter whether the
administrator reached it through the global row or a tenant's.
