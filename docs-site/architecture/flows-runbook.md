# Flows runbook

Operate the native engine together with the executor, native flow workers and PostgreSQL.
This runbook is derived from Falcone code, falcone-workflow `ff8da1c0` and falcone-charts
`20979da7`. The restart steps and fault actions have not been tried on a running installation
for this documentation change. RC 1 is non-production.

## Check health

Check workload readiness, recent restarts, logs and dependency access separately. A live process
can still be unable to accept or advance work. Use your installation's namespace and workload
names; do not paste credentials or full flow inputs into incident reports.

| Part | Check | Interpretation |
| --- | --- | --- |
| Console | Load the console and read a known run in the correct workspace. | Confirms browser/API access, not background execution health. |
| Control plane | `/healthz` and `/readyz`, then an authenticated API read. | Checks PostgreSQL access; secret-backend health is reported separately. Check routing and identity too. |
| Executor | `/healthz` and `/readyz`, then a scoped run read and `/metrics`. | Its health handler returns process status; it does not prove engine/database access. |
| Engine | `/livez` and `/readyz`, pod status and migration Job status. | Liveness is independent of dependencies. Readiness checks configuration, database reachability, runtime role and schema compatibility. A dispatch hold is reported separately. |
| Native flow worker | `/livez` and `/readyz`, pod status and step progress. | Readiness probes the metadata store, signing key and engine; liveness alone does not prove it can claim work. |
| PostgreSQL | Database workload readiness and a read through each configured runtime role. | Check connection exhaustion, connectivity and schema/role errors. A ready database pod alone does not prove either application's access. |

Health sources: `apps/control-plane/server.mjs` and `health-response.mjs`,
`apps/control-plane-executor/src/runtime/server.mjs`,
`apps/workflow-worker/src/native-worker-runtime.mjs`; falcone-workflow
`packages/engine/src/health/index.ts`; chart `templates/alpha-workflow.yaml`,
`templates/native-workflow-worker.yaml` and their referenced probe scripts.

## Restart one part

Preserve the databases, volumes, configuration and signing material. Do not clear routing maps,
claims or timers to repair a restart. Confirm a known active run and its current node before
and after each change. Restart only one workload at a time and wait for readiness and progress
before moving to another.

For a Deployment, set these placeholders to the workload confirmed in the installed chart,
then run this once for that part. Do not select all deployments together.

```sh
export NAMESPACE='<installation namespace>'
export DEPLOYMENT='<selected Deployment name>'
kubectl --namespace "$NAMESPACE" rollout restart "deployment/$DEPLOYMENT"
kubectl --namespace "$NAMESPACE" rollout status "deployment/$DEPLOYMENT" --timeout=5m
```

A timeout calls for inspection of readiness and scheduling; it is not permission to force-kill
workers. The database maintenance procedure below is separate from this Deployment command.

1. Console: restart its Deployment through the installation's normal rollout mechanism.
   The browser can reconnect and read the same persisted run.
2. Control plane or executor: roll one Deployment, wait for readiness and verify a scoped run
   read. A failed start response is not proof of rejection: check the recorded execution before
   submitting another start. Persisted schedules, deliveries and mappings survive process restarts.
3. Engine: roll its Deployment with the existing chart settings. With the default two copies,
   the chart uses RollingUpdate with zero unavailable copies and one surge copy. The chart
   drains endpoints while engine containers still answer only when there are two engine copies
   and at least one entry in `global.functionsPools` (empty by default). In that configuration,
   engine and TLS containers have a 10-second preStop wait and the pod has a 45-second
   termination grace period. Without this drain, requests in progress can fail briefly during
   the roll: read the recorded execution before repeating a start. The worker retries its
   outcome reports while its lease is valid. PostgreSQL retains graph transitions,
   timers and claims; the remaining/new engine resumes them. Do not rerun migrations manually
   to repair a process crash.
4. Native flow worker: use its Deployment rollout. With the default two copies the same rolling
   strategy applies. Shutdown stops new claims and allows active steps to finish within a bounded
   grace period. The chart defaults the worker grace to 90 seconds and pod termination grace
   to 105 seconds in the two-copy configuration. A forced kill or a step exceeding grace can
   leave an ambiguous outcome; inspect it before any manual retry.
5. PostgreSQL: use the database operator's maintenance procedure and preserve persistent storage.
   Expect temporary engine unreadiness and stopped progress. Verify runtime-role access and
   engine/worker readiness after recovery before admitting more work.

The one-copy chart setting uses Recreate and has an availability gap. A rolling strategy does
not guarantee uninterrupted access if the cluster cannot schedule its surge or the database is
unavailable. External side effects cannot be rolled back by restarting a pod.

The worker retries an identical outcome report, not the external effect. Engine recovery
and a step's `retryPolicy` are separate:

- Before the begin barrier, the current engine requeues an expired claim without consuming an attempt,
  even with `maxAttempts: 1`. The earlier engine behaves differently; see
  [Return to the former Falcone release](#return-to-the-former-falcone-release).
- Without a `retryPolicy`, a begun task lost with its worker can be reclaimed as ambiguous.
  The worker reports `AMBIGUOUS_INVOKE` with `retryable: false` and does not execute it.
- With a `retryPolicy`, a begun task with an expired lease is not reclaimed by a worker.
  Its lease timer fails it with `LEASE_EXPIRED`, marked ambiguous. Falcone exposes no
  ambiguous-retry setting, so that ambiguous lease failure is not automatically repeated.
- A begun step **can be repeated automatically** by its `retryPolicy` after a `startToClose`
  timeout (`TASK_TIMEOUT`) or a failure reported as retryable, while attempts remain and
  the policy allows that error. For example, `http.request` reports `REQUEST_TIMEOUT` and
  `UPSTREAM_UNAVAILABLE` as retryable even though the destination may already have acted.
  Use a retry policy that permits repetition only for idempotent destinations, with
  destination-enforced idempotency for external effects. A timeout does not prove no effect occurred.

Check the step result and destination receipts/audit trail, reconcile late effects, and establish
that repetition is safe before starting replacement work. If the outcome is unknown, do not
blindly repeat it. Lost leases abort local work, but some database/Kafka operations cannot be
cancelled; late effects are possible. See [claims and renewal](/architecture/flows#claims-renewal-and-repeating-a-step).

Restart and repetition sources: chart `values.yaml`, `templates/alpha-workflow.yaml`,
`templates/native-workflow-worker.yaml`, `templates/workflow-pdb.yaml`;
Falcone `apps/workflow-worker/src/native-worker-runtime.mjs`, executor `workflow-backend.mjs`,
`flow-executor.mjs` and `flow-event-delivery.mjs`; falcone-workflow
`packages/engine/src/tasks/index.ts`, `graph/timers.ts`, `graph/retry.ts` and
`packages/worker/src/restart-claims.test.ts`, `restart-outages.test.ts`, `restart-chaos.test.ts`.
Executor paths in this section are relative to `apps/control-plane-executor/src/runtime/`.

## Common faults

| Fault and sign | Likely cause | Action |
| --- | --- | --- |
| Engine not reachable: API reports `WORKFLOW_BACKEND_UNAVAILABLE`, claims stop, last-request gauge is zero. | Engine unready, transport/TLS failure, service routing or network policy. | Check engine readiness and its database first; check configured endpoint, trust files and network policies without printing secrets. Restore access, then read the existing execution before retrying a start. |
| Database not reachable: engine readiness fails, metadata reads fail or workers become unready. | Database outage, exhausted connections, wrong runtime role or incompatible schema. | Check database workload, connection limits and role/schema diagnostics. Restore the configured database connection; wait for engine and worker readiness. Do not replace durable state with an empty database. |
| Quota reached: start returns `429 QUOTA_EXCEEDED`; rejected-start quota rate rises. | Workspace/tenant admission or start-rate limit, or quota evaluation failing closed because the evaluator throws or reports `metering_unavailable` (for example, metadata database access fails). | Inspect the reported quota dimension and active runs. If usage is below the limit, check metadata database access and quota evaluation before raising a quota. Wait for capacity or adjust the authorized plan/quota through normal administration; avoid retry loops and do not bypass admission. |
| Step never ends: oldest active age rises, node stays running or waiting. | Intentional wait/approval, slow dependency, missing heartbeat or lost worker. | Inspect node state, deadline, attempts and worker health. Resolve an expected approval/signal; repair dependency/worker access. Use the supported cancel API when needed; terminate is refused for native runs with `400 NATIVE_TERMINATE_UNSUPPORTED`. Inspect external effects before retrying; cancellation cannot undo them. Set suitable timeouts in a new published version; a `startToClose` timeout can repeat a begun step under its `retryPolicy`, so permit retries only for idempotent destinations. |
| Schedule does not start: scheduled delay rises or expected occurrence is absent/skipped. | Paused registration, invalid timezone/cron, catch-up expiry, overlap, quota or scheduler/backend outage. | Check the published five-field cron, timezone, pause state, occurrence status and next due time in executor metadata/API. Check executor health and rejected-start reason; repair the cause before resuming. Expired/skipped occurrences are not a promise of later execution. |
| Web start refused: `401 INVALID_SIGNATURE`, `400` for bad input, or `429 RATE_LIMITED` with `Retry-After`. Admission and backend errors can also prevent a start. | Unknown/deleted address, paused hook, wrong signature, sender timestamp more than 300 seconds off, or missing/changed `FLOW_TRIGGER_SECRET_KEY` all return the same 401. Hook limits are 60 starts per minute per hook or 30 refusals per minute per source; bad input and quota/backend failures are separate causes. | Confirm the published address and signing format using the tenant guide. Read the hook's `paused` field through the authenticated API: neither the shared 401 nor `lastResult: authentication_failed` distinguishes a paused hook from other authentication failures. Check the sender's clock and verify that all executor copies reference the same stable `FLOW_TRIGGER_SECRET_KEY`, without printing it. Correct input for 400; honor `Retry-After` for 429 rate limits and inspect admission/backend errors separately. Preserve delivery identity when retrying; never disclose signing secrets in logs. |
| Email disabled: `email.send` fails with `CAPABILITY_UNAVAILABLE`. | No SMTP settings are configured. | Check chart email enablement and configure email through normal administration if required. |
| Bad or missing mail configuration: native flow worker pod does not start or rollout does not finish. | With email enabled, the chart requires the email Secret and its `password` key; a missing mount prevents pod startup. An empty password file or invalid SMTP settings causes `SMTP_CONFIG_INVALID` and worker process exit at startup. | Check pod events and the `native_worker_config_invalid` log event; correct the Secret or settings without printing credentials. With no healthy older worker copy left, every step type stops, not only email. Wait for worker readiness and progress after repair. |
| Email not sent: configured `email.send` fails or its outcome is unknown. | SMTP connectivity/TLS/authentication failure or recipient rejection. | Check non-secret SMTP settings, SMTP access and the step result. A lost SMTP acknowledgement can mean mail was accepted: do not resend until duplicate delivery is safe. |

Fault sources: executor `workflow-backend.mjs`, `flow-executor.mjs`, `flow-event-delivery.mjs`,
`flow-quota-gate.mjs`, `public-flow-hooks.mjs` and `server.mjs`; worker `apps/workflow-worker/src/native-worker-runtime.mjs`
and `activities/email-send.mjs`, `activities/smtp-settings.mjs`;
chart `templates/native-workflow-worker.yaml` and `values.yaml`. Use the
[DSL reference](/architecture/workflow-dsl-reference) for supported step policies.

## Measurements

The executor `/metrics` exposes the RC 1 native flow measurements below.

| Series | Meaning and operator response |
| --- | --- |
| `falcone_flow_runs_started_total` | Accepted top-level runs by `start_type`; use rate/increase to compare traffic. |
| `falcone_flow_runs_ended_total` | Observed terminal top-level runs by `result`; a rising failed/terminated rate needs run inspection. |
| `falcone_flow_runs_active` | Persisted unfinished top-level mappings; rising count may mean congestion or waiting work. |
| `falcone_flow_oldest_active_run_age_seconds` | Age of oldest active mapping with a start timestamp; compare with expected waits and deadlines. |
| `falcone_flow_starts_rejected_total` | Rejections/skips by `start_type` and `reason`; distinguish quota, overlap, pause, expiry and unavailability. |
| `falcone_flow_scheduled_start_delay_seconds` | Automatic scheduled occurrence commit delay from its planned instant; investigate scheduler/backend lateness. |
| `falcone_flow_engine_last_request_success` | Last request answered: 1; transport failure: 0. No sample before the first request. HTTP error responses still count as answers. |

Process event counters reset at restart: apply `rate`/`increase` before summing copies.
Active count and oldest age are shared database snapshots: do not sum them across replicas.
Snapshots refresh asynchronously at most once every 30 seconds; errors retain the last successful
snapshot and initial active gauges are zero. Last-request gauges are not proactive probes.
Terminal counts depend on observation/reconciliation, not only on when the engine ended work.

Functions invoked by flows also have these control-plane measurements:

| Series | Meaning and operator response |
| --- | --- |
| `falcone_function_calls_ended_total` | Outcomes by `result`, counted once after retries; inspect rising Function, time-limit, refusal or platform errors. |
| `falcone_function_pool_full_total` | Final capacity refusals after retries; check pool capacity. An unreachable pool does not increment it. |
| `falcone_function_call_duration_seconds` | Histogram of admission, retry and execution latency; compare quantiles with expected step duration. |
| `falcone_function_builds_ended_total` | Durable build totals by `language` and `result`; investigate failed builds. These database snapshots must not be summed across replicas. |
| `falcone_function_pool_last_request_success` | Last invocation request answered per fixed `pool` slot; zero means transport failure, not capacity refusal. Build preparation requests are excluded. |

Call outcome/pool-full counters reset with the process. Accepted asynchronous calls count only
when their background runner commits the end while still owning the call, not on acceptance or
waiting rounds. The complete series, fixed labels and collection rules are in
`docs/reference/rc1-runtime-metrics.md` (repository reference), implemented by the executor
and control-plane `metrics-registry.mjs`. Choose alert thresholds from the installation workload.

## Return to the former Falcone release

The former Falcone release is **v0.6.206 (20 November 2026)**. It runs flows on its earlier
engine, which must be present. It has older forms of cron schedules, HMAC-signed webhook
starts, platform-event starts, child flows and approvals with optional timeouts and
approve/reject decisions. Child flows require an explicit `flowVersion`. Approval
`approvers` is only a free list of strings; the signal carries an `approved` decision
and an `actor`, rather than the current approval-decision contract.

That release cannot resume active native runs because it has no native workflow backend.
It also lacks:

- `apiVersion: v1.1` and `map` loops;
- the top-level run `timeout` and `onFailure` step;
- approval `onTimeout` and cron `options.timezone`;
- event trigger `topic` and `filter` fields;
- the public webhook address `/v1/flow-hooks/{hookId}` and its pause, resume and
  rotate-secret management;
- working `email.send`: it always fails with `CAPABILITY_UNAVAILABLE`.

Do not send definitions using these newer features or active native runs to v0.6.206.

For the previously delivered native engine, the staging chart at `20979da7` documents the
way back from its recovery update: revert that chart update and full sync to engine digest
`d6a014f265bd4ccbf07594b38be3433aa65a8e653b09e2aa2a7766a9b481463a`
and migration Job `in-falcone-alpha-workflow-migrate-c12f4ac88e43`.
The engine copies roll one after another; no database reversal is needed for that update.
This engine rollback is a separate, smaller step than downgrading the whole platform to v0.6.206.
After this engine rollback, a step with a `retryPolicy` consumes one attempt if its claim
is lost before the begin barrier. With `maxAttempts: 1`, or on the last attempt, it fails
with `LEASE_EXPIRED` although it never started. Restart engine and workers only when few
steps are being claimed, and check for such failed steps afterwards.
The same chart documents returning engine and native worker independently to one copy with
`global.alphaWorkflow.engineReplicas=1` and `global.nativeWorkflowWorker.replicas=1`:
this selects Recreate, removes their PDBs and introduces an availability gap. The worker's
one-copy defaults are 60 seconds drain and 75 seconds pod termination grace.
These settings do not translate definitions or make the former platform native-run compatible.

Before either rollback, pause automatic starts and restrict inbound starts. Record active runs,
versions, mappings and uncertain effects. Confirm the selected image/chart combination against
an isolated restored copy and retain a compatible release for newer flows and active native runs.
If the target cannot read a run or rejects a definition, stop and return to the compatible release;
do not clear state, republish as an older definition or restart effects blindly.

Sources: Falcone tag `v0.6.206`, `apps/control-plane-executor/src/runtime/` and
`packages/internal-contracts/src/flow-definition.json`, worker
`apps/workflow-worker/src/workflows/DslInterpreterWorkflow.ts` and
`apps/workflow-worker/src/activities/email-send.mjs`; engine `graph/timers.ts` and
`graph/retry.ts` under `packages/engine/src/` at `c12f4ac`; chart `docs/rc1-rolling-updates.md`
at `20979da7`. The rollback steps have not been tried on a running installation for this change.
Backup and recovery procedures belong to
[Flows and Functions](/operations/backup-restore#flows-and-functions).
