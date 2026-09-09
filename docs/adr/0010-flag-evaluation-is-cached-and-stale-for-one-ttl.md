# Flag evaluation is cached, and a change is accepted up to one TTL late

§34 says a database-backed provider must not query Postgres for every feature
evaluation. Two layers do that: a memo for the life of one request, keyed on
the resolved `TenantRequestContext` object, and a bounded in-process TTL map
keyed by municipality and environment whose lifetime is
`FEATURE_FLAG_CACHE_TTL_MS`. `src/modules/feature-flags/evaluation-scope.ts`
owns the first, `src/modules/feature-flags/cache.ts` the second, and
`src/modules/feature-flags/source.ts` is where the two meet the repository.

The consequence is the decision: **an administrator's change to a flag takes
effect up to one TTL later on any instance that did not serve the write.** That
is accepted, not tolerated.

## Why staleness is the right trade here

A feature flag never grants a permission (§33). It decides whether a capability
exists for a tenant; whether an actor may invoke it is a permission check the
capability makes for itself, every time, against the resolved context. So the
worst case of a stale `true` is a capability that is visible for a few seconds
after it was switched off — and every action behind it is still refused by its
own authorization — and the worst case of a stale `false` is a capability that
appears a few seconds late. Both are cosmetic. Neither is an authorization
outcome, which is what §34 means by prioritising correctness for
authorization-adjacent behaviour: the flags are not the thing that has to be
immediately correct, because they are not the thing that decides.

Cross-instance invalidation was rejected rather than deferred. §34 asks the
strategy to account for Vercel's execution model, and under it the write is
served by one short-lived instance, which is the one instance whose cache does
not matter — it is gone in a moment. Busting it would look like invalidation
while leaving every other instance exactly as stale as it is now. Real
invalidation needs a channel every instance listens on, which is a piece of
infrastructure (a pub/sub, or a shared cache with its own availability story)
bought to shorten a delay that is cosmetic by §33. When §36's administration
surface makes the delay visible to the person who just toggled a flag, the
answer is to tell them the window exists, and the cheap improvement — a shorter
TTL for the tenant that just wrote, or an admin surface that reads past the
cache — is available then without any of that.

The TTL is configuration and can be set to `0`, which disables the cross-request
layer entirely; `.env.test` does exactly that, so an integration test reads the
row it just wrote. The per-request memo still applies at `0`, so one request
still costs one query.

## Memory is bounded as well as time

§35 asks for both. The TTL map holds at most `FEATURE_FLAG_CACHE_MAX_ENTRIES`
entries and evicts from the front of its insertion order, which — because every
entry gets the same lifetime — is also the entry closest to expiring. Eviction
is counted, so an instance thrashing because it serves more tenants than the
bound is legible rather than silently slow. The per-request memo needs no bound
of its own: it is a `WeakMap` keyed on the request's context object, so an
entry becomes unreachable when the request ends.

Rejections are handled differently in the two layers, deliberately. The memo
keeps its rejection, because two reads within one request must not disagree.
The TTL map drops the entry when the load fails, because keeping it would go on
answering from an outage for a whole TTL after the store came back.

## An unreachable store degrades capability, not availability

The source logs the failure with its technical detail — once per read, and the
memo means one request performs one read — and rethrows. The OpenFeature SDK
turns a provider's throw into the caller's default value with an `ERROR`
reason, and the caller's default is the registry's, which is `false` for every
declared flag (§35, CODING_STANDARDS 5.2). So an endpoint that consults a flag
during a Neon outage behaves as though the capability were off. It does not
return a 500, and the user sees no technical detail (CODING_STANDARDS 7.1).

Swallowing the throw and returning an empty row set would reach the same
boolean by claiming the tenant has no flags, which the resolution would then
report as `DEFAULT` rather than `ERROR` — an outage indistinguishable from a
tenant nobody has configured. The log line is at `error` level for the same
reason: nothing is refused and no user sees a failure, which is exactly why it
has to be loud.

## Observability

Every scope that read anything reports what it cost under the request's
correlation id (§86, CODING_STANDARDS 7.3): this request's memo hits, cache
hits and misses, and the process's cumulative counters and entry count as of
the read. At `info`, which is `LOG_LEVEL`'s default, because §86 lists
feature-flag cache hit/miss metrics among the things production logging should
include — a per-request cost line would otherwise be `debug`, but a metric
nobody can see at the deployed level is not observability. The counters are
cumulative so that a hit rate is computable from a single line; one request's
single read cannot express one.

The bound is `FEATURE_FLAG_CACHE_MAX_ENTRIES`, 256, and
`tests/unit/feature-flag-cache.test.ts` pins the number so changing it is a
reviewable decision rather than a tuning edit (CODING_STANDARDS 8.5).

One caveat is worth writing down, because no type enforces it: the per-request
memo is keyed on the resolved context *object*. `requireScope` returns
`{ ...context, scope }` — a new object — so a call site that evaluates from a
derived context misses the memo and is answered by the TTL map behind it. That
costs a query and a log line and cannot cost a wrong answer, since every layer
is keyed by something the request resolved to. It is pinned in
`tests/unit/feature-flag-observability.test.ts`.
