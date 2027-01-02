# RC 1 runtime metrics

The existing executor and control-plane `/metrics` endpoints expose the following
native workflow and native Functions series for staging RC 1. Labels never contain
tenant, workspace, flow, Function, user or run identifiers, URLs or error messages.

| Service | Name | Type and labels | Meaning of a high value |
| --- | --- | --- | --- |
| Executor | `falcone_flow_runs_started_total` | Counter: `start_type` | More accepted runs. |
| Executor | `falcone_flow_runs_ended_total` | Counter: `result` | High failed/terminated rate indicates unsuccessful runs. |
| Executor | `falcone_flow_runs_active` | Gauge, no labels | Concurrency or unfinished work. |
| Executor | `falcone_flow_oldest_active_run_age_seconds` | Gauge, no labels | Long-running or stuck work. |
| Executor | `falcone_flow_starts_rejected_total` | Counter: `start_type`, `reason` | Missed work, refusal or overlap. |
| Executor | `falcone_flow_scheduled_start_delay_seconds` | Gauge, no labels | Scheduler or engine lateness. |
| Executor | `falcone_flow_engine_last_request_success` | Gauge, no labels | 1 means the engine answered its last request; alert on 0. |
| Control plane | `falcone_function_calls_ended_total` | Counter: `result` | High error/refusal rate indicates failing calls. |
| Control plane | `falcone_function_pool_full_total` | Counter, no labels | Calls refused after capacity retries. |
| Control plane | `falcone_function_call_duration_seconds` | Histogram: `le` on buckets | Slow execution, admission or retries. |
| Control plane | `falcone_function_builds_ended_total` | Counter: `language`, `result` | High failed rate indicates unsuccessful source builds. |
| Control plane | `falcone_function_pool_last_request_success` | Gauge: `pool` | 1 means this pool answered its last request; alert on 0. |

## Fixed label lists

- `start_type`: `manual`, `cron`, `webhook`, `platform_event`, `retry`, `other`.
- Run `result`: `succeeded`, `failed`, `cancelled`, `terminated`, `timed_out`, `other`.
- Start `reason`: `overlap`, `expired`, `invalid_input`, `quota`, `forbidden`,
  `unavailable`, `refused`, `paused`, `filtered`, `invalid_event`, `chain_limit`, `other`.
- Call `result`: `success`, `function_error`, `time_limit`, `refused`, `platform_error`.
- Build `language`: `python`, `javascript`, `typescript`, `go`, `java`, `dotnet`, `other`.
- Build `result`: `succeeded` for completed builds, including a first deployment
  already routed when deleted during preparation; `failed` for actual build or
  preparation failures (including builder loss, busy/unavailable builders, worker
  refusal and preparation timeout); `other` for deletion before serving or
  replacement by a newer deployment (`SUPERSEDED`). Build records and API statuses
  are unchanged. Previously collected counter values are preserved.
- `pool`: `default`, `pool_1` through `pool_8`, `other`. `default` represents
  `NATIVE_WORKER_URL`; numbered slots follow array order in the validated pool
  configuration file. Keep that order stable for dashboard continuity. Pool
  profiles, addresses and workspace names never enter labels.
- Histogram `le`: `0.005`, `0.01`, `0.025`, `0.05`, `0.1`, `0.25`, `0.5`, `1`,
  `2.5`, `5`, `10`, `30`, `60`, `300`, `+Inf`. Also exposes `_sum` and `_count`.

Unknown values become `other`, or `platform_error` for call outcomes.

## Counting and collection

Only top-level runs contribute to started, ended, active and oldest-age metrics;
child runs discovered while reading a parent are excluded.

Starts count when their routing mapping is inserted; replayed deliveries and
scheduled acceptance retries do not count again. Ends count when a terminal engine
response changes unfinished routing metadata. Reconciliation also observes runs
that nobody reads. Scheduled skips/refusals count after the occurrence transaction
commits. Delay measures that commit against the planned instant for automatic scheduled starts; manual triggers leave it unchanged. Event filter and
pause skips count when delivery is settled. A Function call counts once after all
retries; transient busy responses followed by success do not increment pool-full.
Pool-full requires an actual capacity refusal on the last worker attempt; an
unreachable pool does not increment it.
Call duration includes token acquisition, retries and execution.

Event counters reset with the service process. Apply Prometheus `rate`/`increase`
before summing replicas. Dependency gauges have no sample before the first request and describe the last
request, rather than a proactive health probe. The Function pool gauge covers invocation requests only; build preparation requests are excluded. Caller cancellation leaves engine
health unchanged. An HTTP error still counts as an
answer; transport failure does not.

Active-run count and oldest age use one indexed aggregate query. Build counts use
one query over a bounded table keyed by language/result. A database trigger increments
durable totals exactly once on the first terminal transition, in the same transaction.
Existing terminal builds seed the totals on migration. Function or tenant deletion
does not remove totals; rolled-back transitions do not count. Build counts include
earlier process lifetimes. Do not sum these database snapshots across replicas. Reads run
asynchronously on the first scrape and at most once every 30 seconds, including
after failures. A pending read prevents overlapping reads. Each service uses a
separate one-connection pool with one-second connection, server statement and
client query timeouts. Runs, calls and scrapes never await these counts. On failure,
scrapes retain the last successful snapshot. Before the first snapshot, active
gauges are zero and build series may be absent. Old mappings without a recorded
start time contribute to active count but not oldest age.

## Chart follow-up and staging check

The separate falcone-charts work needs both scrape targets and alerts on failed
run/call/build rates, rejected starts, pool-full rate, active count, oldest age,
scheduled delay and last-request gauges, plus histogram quantiles for call latency.
Choose thresholds from staging workload. No chart or dashboard change is included.

Compare scrapes before and after a manual run, scheduled start, failed run,
Function call and build. Allow 30 seconds plus a scrape for snapshots and the
reconciliation interval for terminal runs. Check each corresponding series and
verify that no resource identifier appears. Roll back by reverting the merge.

Webhook refusals count once for authenticated deliveries to known hooks: malformed
JSON or descriptor failures use `invalid_input`, paused hooks use `paused`, and
start-rate or admission limits use `quota`. Unknown hooks, unauthenticated requests
and oversized bodies rejected before authentication are excluded. Backend refusals
retain their existing reason and are not counted again by webhook admission.
Manually triggered schedules count preparation and overlap refusals before an
occurrence exists; later refusals count through the persisted occurrence.

For native calls with `responseMode: "accepted"`, the accepting request does not
count as an ended call. The background runner counts once after committing the
end while it still owns the call. Waiting rounds (including busy and version
starting responses) do not count. Duration includes time waiting since acceptance.
An unsent `not_started` call counts as `refused`; `result_unknown` counts as
`platform_error`. A `POOL_FULL_TIMEOUT` also increments pool-full once.
Calls closed by Function deletion in `closeCallsOfDeletedFunction` are excluded
from these process counters. Acceptance failures `FUNCTION_QUEUE_FULL` and
`INVOCATION_NOT_RECORDED` are excluded as no background call was accepted;
native admission refusals are counted as `refused`.

## RC 2 native flow worker

The native entry point exposes unauthenticated `GET /metrics` on its own port.
`NATIVE_WORKER_METRICS_PORT` defaults to **9465**; **0** disables it. Invalid,
occupied or health-port-conflicting values log `native_worker_metrics_unavailable`
once and leave execution and `/readyz` working. The Temporal entry point is unchanged.
Metrics remain available during SIGTERM draining until the last step ends (or the
shutdown grace aborts it). Recording failures cannot change step reports.

| Name | Type and labels | Meaning and reason to investigate |
| --- | --- | --- |
| `falcone_flow_step_duration_seconds` | Histogram: `step_kind`, `result`, bucket `le` | Execution after begin and credentials, ending before reporting. Increasing tail latency suggests slow dependencies. |
| `falcone_flow_steps_running` | Gauge: `step_kind` | Executing attempts; sustained saturation suggests slow steps or insufficient capacity. |
| `falcone_flow_step_errors_total` | Counter: `step_kind`, `error_class` | Unsuccessful attempts; increases in platform, timeout or unknown outcome warrant investigation. User errors suggest invalid inputs or application failures. |
| `falcone_flow_worker_claims_total` | Counter: `result` | Task, empty, refused or transport failure answers. Sustained refused/error growth suggests engine or connectivity problems. Empty is normal when idle. |
| `falcone_flow_worker_report_retries_total` | Counter | Repeated completion/failure report requests after lost answers; increases suggest engine connectivity trouble. Heartbeat retries are excluded. |
| `falcone_flow_worker_last_claim_age_seconds` | Gauge | Seconds since a task or empty claim answer, or a successful lookup with no unfinished workspace. Starts at worker startup. Read only while in_use is below capacity. Even then, age can grow normally when every workspace with unfinished runs has reached `NATIVE_WORKER_WORKSPACE_CONCURRENCY` (default 2). An idle healthy worker stays near the polling interval (up to two seconds). Before treating growing age as engine/database trouble, check `falcone_flow_worker_claims_total{result="error"}` or `{result="refused"}` and `/readyz`. |
| `falcone_flow_worker_capacity` | Gauge | Configured concurrent places; compare with in_use. |
| `falcone_flow_worker_in_use` | Gauge | Reserved places, including pending claims, credential waits and reports. Sustained capacity use suggests backlog. It can exceed the sum of steps_running. |

`step_kind` comes from the native worker's own supported type list:
`http.request`, `db.query`, `storage.put`, `storage.get`, `events.publish`,
`email.send`, `llm.complete`, `functions.invoke`; unknown values become `other`.
Step `result` is `success`, `error`, `timeout` or `cancelled`. Error classes are
`user`, `platform`, `timeout`, `cancelled`, `unknown outcome`. Known author/input error codes (validation, forbidden resource access, missing resources,
schema, size limits, tenant function failures and disallowed models) count as user errors.
The single `STEP_ERROR_CLASSES` table in `native-worker-runtime.mjs` lists known codes
for Postgres, Mongo, storage, events, email, AI, HTTP and Function steps. Producer
coverage tests reject unlisted literal codes. `MONGO_CONFLICT` is a user error;
`INSUFFICIENT_PRIVILEGE` is a platform error because Falcone supplies the database role.
Transient DNS failures count as platform; a non-transient missing host counts as user.
Unmapped codes default to platform, with recognized timeout/cancellation/unknown-outcome
codes classified accordingly. Refused and failed claims do not reset claim age. No identity, name, input or error text becomes a label
or help text. Every engine retry is a new attempt. Ambiguous reclaimed invocations
count one unknown-outcome error and no duration, because they are never executed.
At the step's end the worker freezes duration and lowers steps_running, then awaits
any pending heartbeat and checks lease expiry/cancellation before recording one outcome.
Lease loss and cancellation at that check cannot always be distinguished: both count
as cancelled, overriding a successful or failing step. A lease lost later, while the
completion/failure report is repeated, keeps the step's recorded result and duration.
Running and reserved places return to zero on abort,
even if a dependency ignores cancellation. Credential failures count errors without
an execution duration; credential waiting is excluded from steps_running.

Histogram buckets in seconds are **0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5,
1, 2.5, 5, 10, 30, 60, 300, +Inf**. The 300-second bucket covers fixed worker-side step deadlines, including the
90-second function invocation request deadline. `llm.complete` has no fixed
worker-side time limit: it follows the renewable task lease and cancellation
signal. Calls longer than 300 seconds fall into `+Inf`.

Deployment is staging only, after administrator approval. The separate charts change
must set the port setting, scrape each native worker pod at `:9465/metrics`, and allow
Prometheus to reach that TCP port through an internal network rule. Never publish
this port outside the cluster. There is no database migration. Verify one successful
and one failed step, absence of flow identities, ten idle minutes with a small claim
age, and unchanged readiness. Roll back the scrape target and any associated alerts
before reverting this worker change.
