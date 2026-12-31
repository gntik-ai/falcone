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
