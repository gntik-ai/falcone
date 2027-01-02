# workflow-worker

Falcone Temporal **DSL interpreter worker**. Hosts the single generic
`DslInterpreterWorkflow` that executes any flow definition (apiVersion `v1.0`,
`packages/internal-contracts/src/flow-definition.json`) and the harness activities the
flow activity catalog (#360) plugs into.

## TypeScript / CommonJS deviation (why this is not an `.mjs` ESM service)

Unlike sibling services (`packages/realtime-gateway`, `packages/scheduling-engine`),
this package is **TypeScript compiled to CommonJS** and **deliberately does NOT declare
`"type": "module"`** in `package.json`.

This is a hard constraint of the **Temporal TypeScript SDK**, not a style choice:
`@temporalio/worker` processes workflow code through its **deterministic bundler**
(`bundleWorkflowCode`, Webpack under the hood). The bundler + the determinism sandbox
intercept Node built-ins at the module level, which is incompatible with Node's native
ESM loader (`import.meta`, top-level `await`, ESM resolution). The supported path is
CJS output. See `tsconfig.json` (`"module": "CommonJS"`).

## Runtime configuration (env)

| Variable             | Default            | Purpose                                    |
| -------------------- | ------------------ | ------------------------------------------ |
| `TEMPORAL_ADDRESS`   | `127.0.0.1:7233`   | Temporal frontend gRPC address             |
| `TEMPORAL_NAMESPACE` | `falcone-flows`    | Temporal namespace (tenancy ADR #356)      |
| `TEMPORAL_TASK_QUEUE`| `flows-main`       | Task queue the worker polls                |
| `WORKER_HEALTH_PORT` | `8080`             | HTTP probe port (`/livez`, `/readyz`)      |

Graceful shutdown: `SIGTERM`/`SIGINT` stops accepting new tasks, drains the current
poll, and exits 0.

## Node-ID activity naming convention (normative contract for monitoring #366)

Every activity dispatched by `DslInterpreterWorkflow` sets the Temporal **`activityId`
to the DSL node id** (optionally suffixed `#<loopCounter>` for an iterated node), via
`activityIdForNode` in `src/shared/naming.ts`. Because `activityId` is surfaced verbatim
on the `ActivityTaskScheduled` history event:

```text
history event ActivityTaskScheduled.activityId === DSL node.id   (or node.id#<n>)
```

every history event maps back unambiguously to a canvas node — no custom header parsing.
**#366 monitoring depends on this exact encoding.** Changing it is a breaking change to
the monitoring contract. A history-mapping test asserts it
(`tests/env/workflow-worker/node-id-naming.test.mjs`).

## Activity-interface contract (the #360 plug-in seam)

The activity catalog (#360) implements `executeTask` against the
`ActivityInput` → `ActivityResult` envelope in `src/shared/types.ts`:

```ts
interface ActivityInput {
  nodeId: string;                       // DSL node id (also the Temporal activityId)
  taskType: string;                     // catalog task identifier
  node: TaskNode;                       // the originating DSL task node
  params: Record<string, unknown>;      // resolved task parameters (node.input)
  tenant: TenantContext;                // tenant isolation envelope (tenantId, workspaceId, ...)
}
```

The interpreter NEVER invokes a task activity without a `TenantContext` (BaaS isolation
rule). This change ships only the stub `executeTask`; the real catalog replaces the body
while keeping the envelope stable.

### Workspace binding — the execution-token workspace is authoritative (#663)

Every first-party activity that touches a workspace-scoped surface — `llm.complete`
(BYOK provider/key/metering), `db.query` (RLS-scoped data), `events.publish`
(`evt.<workspaceId>.<topic>`), `functions.invoke` (function lookup) — executes against
the workspace the **per-execution token is bound to**: `TenantContext.workspaceId`,
which `src/activities/catalog.mjs::dispatchTask` validates against the execution token
(`assertExecutionToken`) **before** any registered activity runs.

`params.workspaceId` (the flow author's task `input`, i.e. `node.input`) is **never** a
legitimate way to choose the workspace. The shared resolver
`src/activities/workspace-binding.mjs::resolveActivityWorkspaceId(params, tenant)`
enforces this for all four activities:

- when the token workspace is present (production), it is used; a `params.workspaceId`
  that **differs** from it is rejected with a **non-retryable `FORBIDDEN`**
  (`"task input may not override the execution workspace"`). A `params.workspaceId` equal
  to the token workspace is a harmless no-op.
- when no token-bound workspace is present (the legacy interpreter graph-walk harness with
  execution-token enforcement disabled), it falls back to `params.workspaceId`.

Without this, a flow author who controls a task node's `input` could inject
`workspaceId: <sibling-workspace-B>` (same tenant) and make the task run against
workspace B's provider/key/quota/data while authenticated as workspace A — cross-workspace
resource theft. Asserted by `tests/blackbox/flow-activity-workspace-binding.test.mjs`.

### Execution-token key derivation rollout

Execution tokens use the `scrypt-v1` key derivation and are accepted only when the signed payload
declares that derivation. This deliberately fails closed for earlier HMAC-derived token formats.
Because a token can remain valid for up to 24 hours, an upgrade that changes this derivation must
be coordinated: pause new flow starts and schedules, wait 24 hours after the last token was minted,
roll out the control-plane executor and workflow worker together using the same release image set,
then resume flow starts. Do not use independent rolling updates of either component for this change.

## DSL → Temporal mapping (flow-definition-mapping.json)

| DSL node    | Temporal primitive                                           |
| ----------- | ------------------------------------------------------------ |
| `sequence`  | sequential awaits of each step                               |
| `parallel`  | `Promise.all` over branch futures                            |
| `task`      | `executeActivity('executeTask', { activityId, retry, ... })` |
| `branch`    | `evaluateExpression` activity per arm; route first truthy / default |
| `wait`      | `sleep(<ISO-8601 duration>)` durable timer                   |
| `approval`  | `setHandler(approvalSignal)`; `condition(signalReceived, timeout)` (no-timeout: `condition(signalReceived)`) |
| `sub-flow`  | `executeChild(DslInterpreterWorkflow)` inside a `CancellationScope` |

Per-task `retryPolicy` is mapped verbatim (`src/shared/mapping.ts`):
`maxAttempts → maximumAttempts`, `backoffCoefficient`, `initialInterval`,
`maximumInterval`, `nonRetryableErrors → nonRetryableErrorTypes`, and the
`timeouts.*` fields → the matching `ActivityOptions.*Timeout`.

### Approval node cancellation semantics

An `approval` node parks the run until the `flowApproval` signal arrives or the optional
`timeout` elapses. Cancelling the execution while it is parked on an approval node terminates
the run as **`Cancelled`** — it is never reinterpreted as a timeout. The timed wait uses
Temporal's built-in `condition(predicate, timeout)`, which manages the durable timer and lets an
external `CancelledFailure` propagate; the interpreter records **no** fabricated approval outcome
for a cancelled node (i.e. it does not write `{approved:false, timedOut:true}`). Legitimate
outcomes are unchanged: a real timeout records `{approved:false, timedOut:true}` and completes,
and an approval signal records `{approved, timedOut:false}` and completes.

### Sub-flow node — load-by-reference resolution

A `sub-flow` node runs the **real referenced child flow**. The parent starts the child as a
Temporal child workflow BY REFERENCE (`executeChild(DslInterpreterWorkflow, { flowId,
version, tenant, … })`), and the child resolves its own definition via the `loadFlowDefinition`
activity. That activity loads the **actual published version** from the control-plane Postgres
`flow_versions` table (`tenant_id, workspace_id, flow_id, version, definition_json`), scoped to
the **parent's tenant and workspace** (`TenantContext.tenantId` / `workspaceId`). It does **not**
substitute a placeholder.

- The store read is wired by `worker-deps.mjs::createFlowDefinitionLoader` (the
  `deps.loadFlowDefinition` dependency that `wireActivityDeps()` injects), bound to the worker's
  Postgres pool. `flow_versions` enforces **FORCE row-level security** keyed on the session GUCs
  `app.tenant_id` / `app.workspace_id`, and the worker connects as the non-`BYPASSRLS`
  `falcone_app` role — so the reader sets both GUCs inside a transaction (transaction-scoped
  `set_config(..., true)`) before the SELECT, which is ALSO explicitly predicate-scoped by
  tenant/workspace/flow/version (defense in depth). A cross-tenant or foreign-workspace
  reference therefore resolves to no row.
- An **unresolvable reference fails the parent** — it never silently completes a placeholder.
  The activity raises a non-retryable failure that `executeChild` propagates to the parent:
  - missing/foreign-scope `flowId`+`version` → `FlowDefinitionNotFound`;
  - a `version` that is not a positive integer → `InvalidFlowVersion`;
  - a stored definition with no nodes → `InvalidFlowDefinition`;
  - the loader dependency not wired into the worker → `CAPABILITY_UNAVAILABLE`.
- Version pinning is preserved across the boundary: the child loads + pins its own definition at
  child-workflow start, recorded in history (replay-deterministic). Top-level executions are
  unaffected — they carry the definition INLINE and never call `loadFlowDefinition`.

Asserted by `tests/env/workflow-worker/subflow-load-referenced-definition.test.mjs` (real-stack,
live Temporal + Postgres) and `tests/blackbox/flows-subflow-load-referenced-definition.test.mjs`.

## Determinism

All workflow code (`src/workflows/**`, plus the pure helpers it imports from
`src/shared/**`) uses ONLY Temporal SDK deterministic constructs — no `Date.now`,
`Math.random`, `fetch`, or I/O. CEL evaluation is delegated to the
`evaluateExpression` **activity** (runs outside the sandbox) per ADR-11 / design D4. The
SDK `WorkflowReplayer` is run over recorded fixture histories to catch regressions
(`tests/env/workflow-worker/replay.test.mjs`).

## Build

```text
pnpm --filter @in-falcone/workflow-worker build   # tsc → dist/ (CommonJS)
node dist/worker.js                                # run the worker
```

The container image (`Dockerfile`, `node:22-slim`, `USER 1000`) is built **from the
repo root** so the worker's workspace deps resolve, consistent with
`apps/control-plane-executor/Dockerfile`.

### Engine-neutral task execution

Native workers can import `runTask` from `src/activities/run-task.mjs` and call
`runTask({ taskType, params, tenant, credential, context }, deps)`. It returns the
step output and throws `TaskError` with `code`, `message` and `retryable` on
classified failures. Unknown task types fail with `UNKNOWN_TASK_TYPE`.
The tenant execution credential is validated before a registered step runs.

The caller supplies context fields `runId`, `rootRunId`, `nodeId`, `attempt`,
`signal` (an AbortSignal), `stepSignal`, and `heartbeat(details)`. Steps pass only
`stepSignal` to their in-flight calls (`http.request`, `storage.get`, `storage.put`,
`llm.complete`, `db.query`, `events.publish`). The native worker sets it; the Temporal
entry point does not, so a Temporal worker shutdown does not abort a running step. Temporal invocation identity
also uses `executionId` and `activityId`; credential-reference ancestry resolution
uses `executionId` with `runId` and the injected ancestry/store dependencies.
Context is engine metadata and does not count toward the step payload budget.

The catalog and `wireActivityDeps` load without Temporal. `llm.batch` and
`largeTask.run` load their Temporal implementations only when called; they remain
outside the native beta surface. The Temporal `executeTask` entry point supplies
context and converts classified task errors to the existing SDK failure types
and retry settings.

## Native beta worker

The same image also ships `node dist/native-worker.js`. This command runs without
Temporal; the default image command remains `dist/worker.js`. Deploy it separately
in falcone-staging only, after the hosted worker engine API has been deployed.
The chart must explicitly select this command; this repository does not enable it.

The control-plane schema initializer applies
`004-flow-native-runs-finished.sql` before the worker starts. The worker discovers
scopes exclusively from unfinished `flow_native_runs`. When the control plane
observes a terminal engine run, it records `finished_at`; older code ignores this
column. Runs whose terminal status has not been observed remain eligible for
polling. The worker does not use a facade credential to read engine run routes.
Its database account needs SELECT on the native routing and execution credential
tables, plus the existing activity routing/configuration privileges.

The chart must provide the required settings below. Native-prefixed settings can
also come from a JSON file named by `NATIVE_WORKER_CONFIG_FILE`; environment
values take precedence and JSON keys omit `NATIVE_WORKER_`. The health and existing
activity/database settings retain their environment configuration.

| Environment variable | Purpose / default |
| --- | --- |
| `NATIVE_WORKER_ENGINE_URL` | Engine origin; HTTPS except loopback tests |
| `NATIVE_WORKER_ENGINE_HEALTH_URL` | Engine health origin, defaults to engine origin; same TLS rule as engine URL |
| `NATIVE_WORKER_ISSUER` | Worker assertion issuer |
| `NATIVE_WORKER_AUDIENCE` | Engine worker audience |
| `NATIVE_WORKER_CALLER` | Worker assertion subject |
| `NATIVE_WORKER_KEY_ID` | Installation-pinned Ed25519 key id |
| `NATIVE_WORKER_ACTOR_SUBJECT` | Worker actor subject required by engine trust |
| `NATIVE_WORKER_SIGNING_KEY_FILE` | Mounted readable Ed25519 private key path |
| `NATIVE_WORKER_INVOKE_URL` | Optional internal control-plane origin; HTTPS or HTTP for loopback and cluster hosts (no dot, `.svc` or `.svc.cluster.local`; IPv6 literals are not cluster hosts) |
| `NATIVE_WORKER_INVOKE_AUDIENCE` | Separate internal invoke audience; required with URL |
| `NATIVE_WORKER_EXCLUDE_FUNCTIONS_WORKSPACES` | Comma-separated workspace ids served by the engine's functions worker |
| `NATIVE_WORKER_CONCURRENCY` | Total tasks, default 8 |
| `NATIVE_WORKER_WORKSPACE_CONCURRENCY` | Tasks per tenant/workspace, default 2 |
| `NATIVE_WORKER_GRACE_MS` | Shutdown drain deadline, default 30000 ms |
| `NATIVE_WORKER_REQUEST_TIMEOUT_MS` | Engine request deadline, default 10000 ms |
| `WORKER_HEALTH_PORT` | Probe port, default 8080 |
| `NATIVE_WORKER_METRICS_PORT` | Metrics port, default 9465; 0 disables it. Inside the cluster only; see [runtime metrics](../../docs/reference/rc1-runtime-metrics.md#rc-2-native-flow-worker) |
| `WORKER_DATA_DSN` | Platform metadata database; existing DSN/component fallbacks apply |
| `FLOW_EXECUTION_TOKEN_SECRET` | Existing platform execution-token verification secret |
| `FLOW_SMTP_HOST` | Mail server for `email.send`; enables the step together with `FLOW_SMTP_FROM` |
| `FLOW_SMTP_PORT` | Mail server port; default 587 (`starttls`), 465 (`tls`) or 25 (`none`) |
| `FLOW_SMTP_SECURITY` | `starttls` (default), `tls` or `none`; `none` only for loopback and cluster hosts |
| `FLOW_SMTP_USERNAME` | Optional sign-in name; requires `FLOW_SMTP_PASSWORD_FILE` |
| `FLOW_SMTP_PASSWORD_FILE` | Mounted file holding the sign-in password (one trailing newline is ignored) |
| `FLOW_SMTP_FROM` | Sender of every message: one address without a display name |
| `NATIVE_WORKER_CONSOLE_URL` | Optional public address of the console (http or https). Approval reminder mail links to the run with it; without it the mail names the run's id |

Mount secrets using the existing installation secret mechanism. Never put signing
keys, database passwords or execution tokens in the JSON configuration file.
Existing activity settings and workspace database routing also apply.

Claims include http.request, db.query, storage.put, storage.get, events.publish,
email.send and llm.complete (without a mail server `email.send` is refused, see
[Email step](#email-step)). They additionally include functions.invoke only when
its internal origin and audience are configured and the workspace is not excluded.
Functions use exactly one POST per attempt to
`/v1/internal/flow-runs/{runId}/function-invocations`, with a short-lived worker
assertion bound to the exact body hash and run. The body is exactly
`{operationId, attemptId, actionId, params}`. The client sends no execution-token
header. The route was merged in #2305; deploy a control-plane image containing
that change before setting `NATIVE_WORKER_INVOKE_URL`. Its contract is documented
in `docs/contracts/flow-function-invocation.md` on main. The assertion uses EdDSA,
the configured key ID and a single invoke audience, and includes the run ID,
a unique `jti` and the lower-case SHA-256 hash of the exact request bytes.
The client allows 90 seconds for admission and execution, including the route's
up-to-15-second wait for a starting run. It preserves refusal codes and their
`retryable` classification while omitting response messages from errors and logs.
The control plane determines authority from the run, verifies its tenant and
workspace binding, and applies the existing function invoke permission check.
The worker supplies no caller roles. All task types still require an
unexpired, matching credential row and a valid run token before execution.
The `storage.put`, `storage.get`, `events.publish` and MongoDB `db.query` steps call the internal
`POST /v1/internal/flow-runs/{runId}/storage-put`, `storage-get`, `events-publish` and `mongo-query`
routes with signed run assertions. See [the resource step contract](../../docs/contracts/flow-resource-steps.md).
They require `NATIVE_WORKER_INVOKE_URL` and `NATIVE_WORKER_INVOKE_AUDIENCE`;
otherwise they fail with `RESOURCE_STEP_DISABLED`. The worker holds no storage,
Kafka or MongoDB credentials.

MongoDB `db.query` steps use the control plane's shared document executor and support
literal operations `list`, `get`, `insert`, `update`, `replace` and `delete`.
`NATIVE_MONGO_UNAVAILABLE` means this installation has no document database
(`MONGO_URI` or `MONGO_HOST`); it is checked at publication and execution.

An `http.request` host name that cannot be looked up fails with `HOST_NOT_FOUND`,
retryable only when the resolver answers `EAI_AGAIN`. Blocked addresses fail with
`SSRF_BLOCKED`. Neither sends anything. The console run page explains each step
code in English and Spanish.

PostgreSQL `db.query` is wired. Do not deploy flows that need an unavailable step
until its wiring is implemented.

### Email step

`email.send` takes `to` (1 to 20 bare ASCII addresses), `subject` (at most 300
characters, no line breaks) and an optional plain-text `body` (at most 256 KiB).
Any other field, including `from`, is refused with `VALIDATION_ERROR`: the sender
is always `FLOW_SMTP_FROM`. The result is `{status, messageId}`. Addresses,
subject, body and server reply texts are not logged or reported.

Without `FLOW_SMTP_HOST` and `FLOW_SMTP_FROM` (and no other `FLOW_SMTP_*` value)
the step is still claimed and fails once, non-retryably, with
`CAPABILITY_UNAVAILABLE`. A partial or invalid configuration stops the worker
at start with a `native_worker_config_invalid` log line that names the setting and
shows no value. `/readyz` never contacts the mail server. Certificates are always
verified; use `NODE_EXTRA_CA_CERTS` for a private certificate authority.

| Outcome | Code | Retryable |
| --- | --- | --- |
| Connection, TLS or greeting failure, or the exchange broke before the message data was sent | `EMAIL_UNAVAILABLE` | yes |
| 4xx reply, including to `MAIL` or `RCPT` | `EMAIL_DEFERRED` | yes |
| 5xx reply, including a refused sign-in | `EMAIL_REJECTED` | no |
| Connection lost, timeout or unintelligible reply (including differing codes within one reply) after the data was sent | `EMAIL_OUTCOME_UNKNOWN` | no |

One refused recipient stops the step before any data is sent. One exchange is
limited to 60 seconds. `starttls` never continues unencrypted.

Apply `005-flow-native-reconciliation.sql` before enabling the worker.
The metadata pool honors `PGSSLMODE` and `PGSSLROOTCERT` through the shared
fail-closed TLS resolver. Credential failures log only a stable code and task/scope
identifiers. The worker rechecks missing start metadata (routing row and execution
credential) for up to 15 seconds while renewing its lease, then fails genuine absence
or mismatch non-retryably. An expired credential fails at once. A waiting task
occupies only its own concurrency slot.
The executor reconciles up to 100 unfinished routing rows every 30 seconds;
terminal metadata updates are best-effort and do not break status reads.

The worker serves workspaces in turn, polls idle queues with backoff up to two
seconds, begins before execution, and renews at a third of the remaining lease.
Function invocation has a 90-second HTTP deadline, allowing the route’s 15-second
admission wait, the Function’s full 60-second deadline, one second for the worker’s
report, and a margin. The assertion retains its 60-second lifetime and is checked
on request arrival, without revalidation after the call. Lease loss and shutdown
also abort it. An ambiguous transport failure is
`FUNCTION_INVOKE_OUTCOME_UNKNOWN`, non-retryable, to avoid repeating side effects.
Heartbeat transport failures retry until lease expiry.
A task the engine offers again after its step had begun (`ambiguous: true`) is not
begun or executed: the worker reports it failed with the non-retryable code
`AMBIGUOUS_INVOKE`.
A refused begin, refused heartbeat or expired lease aborts the step and suppresses
reporting. Completion and failure reports retry connection failures and 5xx responses
with jittered exponential pauses from 250 ms up to 2 s, keeping the same body and
renewing the lease until it expires or shutdown grace ends. A 4xx or refusal ends
reporting; the step itself is never repeated. Outputs above 1 MiB fail with `OUTPUT_TOO_LARGE`. Error reports use
stable codes as messages to avoid leaking task/provider secrets; the engine owns
retry decisions. SIGTERM stops claims immediately and drains until the configured
grace deadline, then aborts remaining steps. Set the pod termination grace longer
than this deadline. `/livez` reports process liveness; `/readyz` requires database
access, a readable signing key and a fresh engine probe. The probe uses a scope
from `flow_native_runs`, including finished rows, and POST `/worker/begin` with
`{}`. The engine authenticates it and answers 400 before any task mutation, without
claiming. With no rows it uses
GET `/readyz` on `NATIVE_WORKER_ENGINE_HEALTH_URL`. Database connection errors do
not erase engine state; each readiness request probes both dependencies again.

Native `llm.complete` requires `NATIVE_WORKER_INVOKE_URL` and its invoke audience;
without the origin it fails with `CAPABILITY_UNAVAILABLE`. It calls the internal
control-plane AI completion route once per attempt. Provider keys, including
workspace secrets, are resolved in the control plane, never in the worker.
Completion cancellation follows the task lease and abort signal. Ambiguous
transport outcomes are non-retryable to avoid billing twice. See
[the AI completion contract](../../docs/contracts/flow-resource-steps.md#ai-text-completions).
