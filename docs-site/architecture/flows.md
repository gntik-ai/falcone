# Flows architecture

Flows run on Falcone's native workflow engine. The console edits YAML and displays runs;
the control plane authenticates and authorizes requests; the executor validates definitions,
records immutable published versions, enforces admission and routes execution operations.
The engine advances durable graphs, and native flow workers execute ready steps.
This describes the non-production RC 1 deployment, not a production support commitment.

## Parts and storage

```text
Console → Control plane → Executor → Native engine (two copies by default)
                              ↓              ↕
                       Metadata DB     Engine PostgreSQL
                                             ↕
                                  Native flow worker (two copies by default)
                                             ↓
                                  Functions and other step services
```

The chart defaults `global.alphaWorkflow.engineReplicas` and
`global.nativeWorkflowWorker.replicas` to two. The worker setting
`global.nativeWorkflowWorker.enabled` is off by default. Enabling it requires the native
engine bootstrap (`global.alphaBootstrap.enabled=true`) and a non-empty
`global.alphaWorkflow.idsConfigMap`; the chart refuses it in production scope. Functions
pools are needed for Function steps to run in a named workspace pool, not for enabling
the worker. Copies share durable state; adding a copy does not create another independent run. These are installation
settings, not a guarantee of placement on separate nodes.

| Part | Responsibility and durable state |
| --- | --- |
| Console | Definition editing and run inspection through authenticated APIs; no authoritative run state in the browser. |
| Control plane | Verified credential scope, public API routing, Function invocation and other platform services. |
| Executor | PostgreSQL flow definitions and versions, backend/run routing mappings, trigger registrations and secrets, schedules and delivery receipts. |
| Engine | PostgreSQL compiled definitions, runs, node occurrences, attempts, timers, transitions and authority bindings. |
| Native flow worker | Claims and executes steps; process memory is not the authoritative execution history. Uses the metadata database for workspace discovery and step services. |
| PostgreSQL | Durable metadata and engine state in their configured databases; runtime roles are separate from migration roles. The chart's engine database is `falcone_workflow_alpha`. |

Source: executor `src/runtime/workflow-backend.mjs`, `flow-executor.mjs`,
`flow-event-delivery.mjs`; engine `packages/engine/src/persistence/` and `tasks/index.ts`;
chart `templates/alpha-workflow.yaml`, `templates/_native-workflow-worker.tpl`,
`templates/native-workflow-worker.yaml` and `values.yaml`.
Executor paths here are relative to `apps/control-plane-executor/`; engine paths are in
falcone-workflow and chart paths in `falcone-charts/charts/in-falcone/`.

## From publication to completion

1. The executor validates the DSL and translates a published version into a native graph.
   The engine stores the compiled definition and its hash. Unsupported constructs are rejected;
   a rejected definition is not silently interpreted as another engine's definition.
2. A manual or automatic start resolves the published version and verified tenant/workspace.
   Admission checks quotas and scope. The executor sends a signed identity assertion and
   idempotency key to the engine and persists the routing mapping for the accepted run.
3. The engine persists the run and its ready nodes. Graph transitions make sequence, parallel,
   branch, wait, approval and child-flow work ready as their conditions become satisfied.
   Timers and waiting states are durable; they do not depend on a browser staying connected.
4. A scoped worker claims a ready task, renews its lease and records the begin barrier before
   performing an external effect. It reports success or failure with its attempt and fencing token.
   The engine commits the outcome and advances the graph transactionally.
5. The executor reads the engine through the stored mapping and translates status and node
   results for the console. Background reconciliation observes terminal runs even when nobody
   opens the run. Failure handlers and cancellation can require outstanding work to settle before
   the run closes; a cancellation request does not undo an external effect.

Source: `workflow-backend.mjs`, `native-flow-definition.mjs`, `native-run-observability.mjs`;
engine `packages/engine/src/graph/`, `runs/` and `transitions/`.

## Claims, renewal and repeating a step

Engine task claims use database locks, a lease generation/fencing token, an attempt identity
and an expiry. Concurrent workers cannot both acquire the same live claim. Heartbeats renew
only the current unexpired claim. A stale completion cannot overwrite a newer attempt.
The native worker schedules renewal at one third of the remaining lease, stops on refusal or
expiry, and retries transport failures only while the lease remains valid.

The worker retries an identical outcome report, not the external effect. Engine recovery
and a step's `retryPolicy` are separate:

- Before the begin barrier, an expired claim is requeued without consuming an attempt,
  even with `maxAttempts: 1`.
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

Inspect the recorded step outcome and the destination's audit trail or receipt to establish
whether the effect happened. Reconcile any late effect, check destination-enforced idempotency
and obtain confirmation that repetition is safe before starting replacement work. If the outcome
cannot be established, keep it unresolved rather than blindly repeating it. Do not promise
exactly-once external effects.

Source: engine `packages/engine/src/tasks/index.ts`, `graph/timers.ts`, `graph/retry.ts`,
`graph/lease-recovery.test.ts`; Falcone `apps/workflow-worker/src/native-worker-runtime.mjs` and `activities/http-request.mjs`.

## Automatic starts

| Start | Native path and checks |
| --- | --- |
| Schedule | Executor metadata schedules persist occurrences, timezone and catch-up state. Due work is claimed with ownership fencing, checks pause and overlap, then uses a stable acceptance identity. Native schedules use five-field POSIX cron; the defaults are skip overlap and a one-minute catch-up window. |
| Web | Public hooks authenticate the raw request with the stored hook signing secret before admission. Registration fixes tenant, workspace and published flow; callers cannot select another workspace in the body. Durable delivery receipts and stable start identities prevent a replay from creating another run. |
| Platform event | Kafka consumption resolves scoped registrations, checks pause/filter/chain limits, persists a delivery and starts through the same admission/backend path. Retrying acceptance reuses its identity. |

Source: `flow-executor.mjs`, `schedule-ownership-epoch.mjs`, `workflow-backend.mjs`,
`flow-event-consumer.mjs`, `flow-event-delivery.mjs`, `flow-trigger-registry.mjs` and executor `src/runtime/public-flow-hooks.mjs`, routed by `src/runtime/server.mjs`.
See the [tenant guide](/guide/flows) for request formats and signing requirements.

## Workspace isolation

Tenant and workspace come from verified credentials, not request-body identity fields.
The executor checks that a stored run mapping belongs to the requested flow and scope before
issuing run operations. Signed engine assertions carry that verified scope; engine queries,
claims and authority resolution bind tenant, workspace and run. Worker service credentials are
resolved for the claimed authority, not supplied by the flow author. Missing mappings fail
closed. A run identifier alone grants no permission to read, cancel or complete it.

Run inputs, outputs and step state are persisted. Apply the same access and retention controls
to the engine database as to executor metadata; do not put platform credentials in flow input.
Use [backup and restore: Flows and Functions](/operations/backup-restore#flows-and-functions)
for recovery boundaries, and the [runbook](/architecture/flows-runbook) for operation.
[ADR-11](/architecture/adrs) is a historical decision, not the current operating design.
