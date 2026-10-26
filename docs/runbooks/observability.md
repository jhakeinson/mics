# Operational telemetry and alert verification (#13, §35, §86)

## What is implemented — and what is not

MICS writes levelled JSON lines to stdout using its in-house logger; no logging
vendor or SDK is involved. `LOG_LEVEL=info` is the production baseline. Raising
it to `warn` removes the successful-request denominator, latency samples and flag
cache metrics, so do not claim those metrics are available at that setting.
Debug logging is **not** required for any signal below.

**This checkout does not configure or enable an external alert.** The rules below
are a deploy-time configuration and verification procedure for the hosting
provider's existing log search/alerting. They are not evidence that someone gets
paged. A production release needs an operator to record the target project,
retention, rule identifiers, recipient, delivery proof and recovery proof in the
release record. If the provider cannot alert on these JSON fields, an equivalent
supported log destination/alert facility must be explicitly configured; stdout
alone is not notification. An unavailable alert facility is a go-live gap, not a
reason to add a vendor SDK silently.

## Signal contract

Every application logger line has `time` (UTC ISO timestamp), `level`, `message`
and `correlationId`. The proxy discards inbound correlation IDs and mints a new
UUID. API success/error/download responses carry `x-mics-correlation-id`; errors
also carry it in the JSON contract. Mutation audit rows use the same resolved
context ID. A server-render/API self-call has a fresh child ID and a
shape-validated `parentCorrelationId` on completion and error logs. The parent is
an **untrusted diagnostic link**, never identity or authorization. Join only
against a real parent invocation; a client can forge that link.

| Selector | Fields and meaning | Level |
| --- | --- | --- |
| `event=api.request.completed` | `routeKind` (`authenticated`, `webhook`, `cron`), `method`, `status`, `durationMs`; exactly one sample per wrapped route invocation, success or refusal | info |
| `event=feature_flags.evaluation` | `durationMs`, `evaluations.total`, `evaluations.failures`, `reads.memoHits`, `reads.cacheHits`, `reads.cacheMisses`, optional `cache` snapshot, `environment`, `municipalityId` | info |
| `event=feature_flags.store_unavailable` | `failureReason=STORE_UNAVAILABLE`, `thrownType`, environment and municipality; safe fallback still succeeds at HTTP level | error |
| `message="Hostname resolved to no tenant"` | `reason`, `hostname`; includes unknown/unverified hosts, not evidence of a tenant's existence | warn |
| `refusalReason=WEBHOOK_SIGNATURE_INVALID` or `WEBHOOK_MESSAGE_ID_ABSENT` | signature/delivery refusal, not successful processing | warn |
| `failureReason=WEBHOOK_SECRET_ABSENT` | webhook deployment cannot authenticate any delivery | error |
| `message="Domain verification did not pass"` | `reason`, hostname, domain and municipality IDs; municipality action usually required | warn |
| `message="Domain verification could not be performed"` | operator-side DNS lookup failure | error |
| `message="Scheduled re-check could not be performed for a domain"` | `reason=LOOKUP_FAILED` or `PROVIDER_UNAVAILABLE` | error |
| `message="Scheduled re-check gave up on a domain"` | `outcome=GAVE_UP`, `action`, last reason; no more automatic retries | info |
| `message="a download failed after its response had begun"` | response already began; HTTP status may still be 200 | error |

API `durationMs` measures wrapper entry through response **headers ready**,
including session/scope checks and mapped refusals, using a monotonic clock. It is
not browser latency or time to a streamed file's last byte. Errors while streaming
are separately logged and must not be overlooked by an alert only on HTTP 5xx.
Automatic framework OPTIONS/405, proxy/Clerk redirects, assets and failures before
application code are not wrapped API invocations; use hosting access/availability
metrics for that perimeter. In particular, do not promise the application has
logged or correlated a redirect that Clerk terminates before the route runs.

Flag `durationMs` covers an outermost accessor scope, either one key's boolean
and config or a full `evaluateFeatureFlags` batch. `evaluations.total` counts SDK
evaluations (two per key); `failures` counts SDK error results, not flags set to
false. Unknown keys and provider errors are visible even when no cache is read.
Separate accessor calls in one request can emit multiple samples; do not treat a
cost line as a unique HTTP request. A memoized rejected read still produces SDK
failure counts on the next accessor call in that request. Store outages do not
have to produce HTTP 5xx: safe fallback is intentional and independently alerted.

Compute TTL hit rate as `sum(reads.cacheHits) / sum(reads.cacheHits +
reads.cacheMisses)` over **cost lines**, not by summing cumulative `cache.hits`
and `cache.misses` snapshots. Memo hits are a different layer and must not inflate
the TTL hit rate. An in-flight coalesced load is a cache hit, not another SQL
query. Zero denominator means no observed TTL reads, not a 100% hit rate. Snapshot
counters reset on cold starts, and each serverless instance has its own cache:
never subtract snapshots from different instances. `cache.expirations`,
`cache.evictions`, `cache.entries` and `cache.ttlMs` diagnose thrashing/staleness;
TTL zero deliberately disables cross-request caching.

Metric lines contain no request URL, query, resident fields, flag config,
cookie, authorization header, IP or body. #13 deliberately changes the earlier
technical-detail policy: API/render/stream/flag faults emit `errorCategory`, a
static `errorName`/`errorMessage`, and optional `diagnosticCode` from an exact
SQLSTATE/network-code allowlist. They never emit arbitrary Error messages,
stacks, names, cause strings or thrown values: driver text can contain resident
SQL parameters or connection credentials. Cause traversal is bounded to four
hops and never invokes getters or stringification. AppError metadata is limited
to bounded operational dimensions; arbitrary nested fields and names are omitted.
For example, `42P01` means a missing relation (check migrations/deployment),
`23505` a uniqueness refusal, `40P01` a deadlock (check transaction ordering),
`28P01` bad DB authentication, `53300` connection capacity, `ECONNREFUSED` a
connection failure and `ETIMEDOUT` a network timeout. Unknown codes are omitted,
not printed. This preserves actionable technical categories without PII.

Domain logs similarly retain hostname/IDs, safe outcome/reason and provider/DNS
category, not arbitrary provider or resolver detail. Failed-signature webhook
logs omit the unverified delivery ID. Public domain-provider instructions in the
authorized UI are unchanged; that is a business contract, not a log payload.
Keep all logs access-controlled and retention-bounded under §73. Do not paste raw
logs, audit diffs or credentials into tickets. Correlation IDs are lookup keys,
not credentials, and are not permission to read the referenced audit trail.

## Queries and first-response rules

Apply a five-minute UTC window and filter to **the production deployment** before
using these selectors; do not mix test or preview traffic into denominators. The
following jq commands run against a provider-exported JSONL window in
`/tmp/mics-window.jsonl`. Export just the application JSON message, not the
provider envelope. They are runnable reference queries; translate the same
predicates and aggregations to the provider's supported syntax when saving rules.

```bash
# API error rate and p95 headers-ready latency (guard the empty window).
jq -s '
  [.[] | select(.event == "api.request.completed")] as $r |
  [$r[] | select(.status >= 500)] as $e |
  ($r | map(.durationMs) | sort) as $ms |
  {requests: ($r|length), failures: ($e|length),
   errorRate: (if ($r|length)==0 then null else ($e|length)/($r|length) end),
   p95Ms: (if ($ms|length)==0 then null else $ms[((($ms|length)*0.95|ceil)-1)] end)}
' /tmp/mics-window.jsonl

# TTL hit rate and SDK failure count (sum per-scope deltas, not snapshots).
jq -s '
  [.[] | select(.event == "feature_flags.evaluation")] as $r |
  ($r | map(.reads.cacheHits) | add // 0) as $h |
  ($r | map(.reads.cacheMisses) | add // 0) as $m |
  {hits:$h, misses:$m,
   hitRate:(if $h+$m==0 then null else $h/($h+$m) end),
   sdkFailures:($r | map(.evaluations.failures) | add // 0),
   evaluationScopeMs:($r | map(.durationMs))}
' /tmp/mics-window.jsonl

# Diagnostic events relevant even when the HTTP request succeeded.
jq 'select(
  .event == "feature_flags.store_unavailable" or
  (.event == "feature_flags.evaluation" and .evaluations.failures > 0) or
  .message == "Hostname resolved to no tenant" or
  .refusalReason == "WEBHOOK_SIGNATURE_INVALID" or
  .refusalReason == "WEBHOOK_MESSAGE_ID_ABSENT" or
  .failureReason == "WEBHOOK_SECRET_ABSENT" or
  (.event == "api.request.completed" and .routeKind == "webhook" and .status >= 500) or
  .message == "Domain verification did not pass" or
  .message == "Domain verification could not be performed" or
  .message == "Scheduled re-check could not be performed for a domain" or
  .message == "Scheduled re-check gave up on a domain" or
  .message == "a download failed after its response had begun"
)' /tmp/mics-window.jsonl

# Reconstruct a known invocation and its immediate self-calls.
jq --arg id '<response-correlation-uuid>' \
  'select(.correlationId == $id or .parentCorrelationId == $id)' /tmp/mics-window.jsonl
```

Initial thresholds below are **proposed operating defaults**, not measured SLOs.
Tune from the measured load baseline and real traffic, document changes, and keep
low-volume failures actionable rather than masking them behind a minimum rate.

| Saved rule / window | Trigger | Action and recovery check |
| --- | --- | --- |
| API failures / 5m | ≥5 completions with status ≥500 AND error rate ≥5%; also ticket any isolated unhandled/stream error | Group by `routeKind`, find error details by correlation ID and deployment timestamp; check database/provider health and most recent rollout. Roll back an implicated deployment through the deployment procedure, never replay a mutation blindly. Recover only after normal traffic has no new matching failures for two windows; verify a successful read and a controlled write plus audit row. |
| API latency / 5m | ≥20 samples and p95 >3000ms for two windows | Compare route kinds, cache miss rate, database saturation and measured scale baseline; inspect slow query plans. A streamed export needs its separate last-byte benchmark. Verify lower p95 under comparable load, not an idle window. |
| Tenant resolution / 5m | ≥10 `Hostname resolved to no tenant` lines or an operator's known-good hostname fails once | Determine whether this is scanning or an affected provisioned hostname. Verify DNS, domain ACTIVE/verified state, deployment hostname configuration and organization linkage without exposing tenant existence publicly. Check a known-good hostname succeeds and an unknown hostname still refuses. Do not activate an unverified domain to silence the alert. |
| Webhook signature / 5m | ≥3 signature/message-ID refusals; any such refusal on a known genuine delivery is immediate investigation | Inspect Clerk delivery status and endpoint URL, compare configured signing secret/version without copying it into a log, check signature headers and raw-body verification. Do not disable verification. Replay a single genuine delivery via Clerk after repair; prove 2xx and the intended mirror row, then repeat to prove idempotency. An unsigned external probe alone is not a reason to rotate secrets. |
| Webhook processing / 5m | Any webhook 5xx completion or `WEBHOOK_SECRET_ABSENT` | Inspect the correlated error and database availability, deploy missing secret securely if configuration is the fault. Replay the failed delivery only after repair. Run the mirror drift check described in [local webhook recovery](<local-webhooks.md>) against the correct environment; successful delivery alone does not prove older missed events were repaired. |
| Domain verification/activation / 5m | Any operator-side lookup/provider error, any scheduled `GAVE_UP`; municipality-side verification warn ≥3 for the same domain | Check DNS TXT without publishing its value, correct project DNS targets and provider credentials/health; inspect `reason` and domain audit history. For GAVE_UP, contact municipality, fix the cause, and deliberately restart through supported domain actions. Verify ACTIVE and successful HTTPS on the actual hostname; a successful cron invocation alone is insufficient. See [scheduled rechecks](<scheduled-domain-rechecks.md>). |
| Flag provider / 5m | Any store-unavailable line OR positive sum of SDK failures | Check database availability and scoped cache metrics; confirm optional capabilities failed closed, not that permissions changed. Unknown-key failures with no store outage point to a deployment/registry mismatch. Repair the store or bad deployment; do not change safe defaults to true. Verify fresh-context evaluation succeeds, SDK failures stop, cache misses recover to hits within configured TTL, and no new failures occur for two active windows. |
| Collection health / 5m | Expected synthetic probe has no completion/correlation sample in two windows | Investigate deployment/log collection before concluding zero errors. Hosting availability checks must also cover failures before the wrapper. Confirm the probe reaches the correct deployment and log retention/ingestion is functioning. |

## Verification before claiming alerts are operational

1. Run unit evidence without a database:
   `pnpm exec vitest run --project unit tests/unit/api-observability.test.ts tests/unit/feature-flag-observability.test.ts tests/unit/logger.test.ts`.
   These assert JSON level filtering, INFO samples, measured durations, successful
   and failed wrappers, concurrent correlation separation, safe default SDK
   failures and absence of sensitive payloads in the new metrics.
2. Obtain the shared integration slot before running the real-database journey:
   `pnpm exec vitest run --project integration tests/integration/audit-actor-identity.test.ts`.
   Its first test crosses proxy-generated ID, real session/route/context, INFO
   completion line, persisted mutation audit row and response header; only Clerk
   and Next request/cache mechanics are substituted. Existing domain-recheck and
   webhook integration suites exercise the scheduled/webhook audit paths.
3. Run the scale/load proof from [the scale runbook](<scale-proof.md>) with fresh
   contexts, the real provider/cache and isolated synthetic database. Record
   population, concurrency, TTL, SQL count, latency percentiles, hits/misses and
   failures. Unit timings are deterministic clock assertions, **not** performance
   measurements.
4. In a non-production environment on the actual hosting platform, generate a
   normal read, controlled mutation, invalid webhook signature and a controlled
   flag-store outage (isolated environment only). For domain verification, use
   a disposable controlled hostname; never damage a live tenant's DNS or rotate
   real secrets for a drill. Confirm each expected log predicate and the absence
   of resident data/credentials. Capture correlation IDs, UTC times and sample
   counts, not raw payloads. A flag store outage must emit the error signal even
   while the caller receives a safe default rather than 5xx.
5. Save the provider rules, route them to a monitored recipient, trigger each
   through its real ingestion path and verify a **delivered notification**. A
   synthetic JSON fixture validates a query only; it does not prove ingestion or
   notification. Capture the rule ID, recipient acknowledgement and timestamps.
6. Remove the injected fault, prove the data-path recovery checks in the table,
   and verify the alert resolves after the required active windows. Confirm an
   informational cache hit does not page. Configure and test collection-health
   monitoring so absent logs cannot masquerade as healthy traffic.
7. Record rule ownership, retention/access controls, escalation contact, evidence
   links and unresolved gaps in the release checklist. Until steps 4–6 have real
   evidence, report **instrumentation verified; external alert delivery unverified**.
