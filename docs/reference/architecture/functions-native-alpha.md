# Per-function native alpha

Issue #2161 adds an opt-in operator API. **#1435 stays open for the
classification gate and bulk selection.** This alpha substitutes an operator
allow-list for classification and accepts only `wasm`; OCI is never a default.

`FUNCTIONS_NATIVE_ALPHA` defaults to off. Enable it with the literal `true` in
staging values only, and set `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST` to comma-separated
function resource IDs. Do not enable it in production values. No chart values
are changed in this repository.

Platform tokens need a verified `platform_operator`, `platform_admin`, or
`superadmin` role plus tenant and singular workspace bindings. Request fields,
query parameters and headers cannot select another tenant or workspace.

GET and PUT `/v1/platform/functions/{actionId}/backend-selection` read and set one
selection. PUT requires `backend` (`native` or `knative`), `targetMode: "wasm"`,
and `generation` equal to the last read generation. An unselected function reads
as Knative at generation zero. Successful writes increment generation and record
the verified subject and database time. Stale writes return 409. Native selection requires allow-list membership. Both directions require explicit
non-production installation scope. Return to Knative remains available after
allow-list eligibility withdrawal. The [workspace migration command](python-workspace-migration.md)
checks Python components and invokes each moved function through its public API. The public function record is unchanged.

Synchronous invocations consume the selection with the switch on. After invoke
authorization, admission reads the selection, scoped active revision binding and
immutable runtime projection in one read-only, repeatable-read transaction.
It copies revision ID, function identity, runtime mode and selection generation
into an owned attempt snapshot. Changes made after acceptance affect future
attempts only. Legacy absent mode maps to `wasm` at the imported revision reader;
OCI and invalid modes refuse with `GW_OCI_NOT_AUTHORIZED`. A Function without an active revision binding refuses with `409 FUNCTION_NOT_BUILT`.
A bound revision that is missing or out of scope refuses with `404 GW_REVISION_UNAVAILABLE`;
see [synchronous invoke refusals 1.5.0](../../contracts/serverless/functions-api/refusals.v1.5.md). Failed selection reads refuse
with the existing `GW_ADMISSION_UNAVAILABLE` in the synchronous route's default
500 `ErrorResponse` (its 503 schema is reserved for Knative availability).
These refusals call no adapter.

A native attempt requires `FUNCTIONS_INSTALLATION_SCOPE=non-production`, current
allow-list membership and the real immutable deployment artifacts from #2167.
It uses the merged native adapter and verified execution credential boundary,
with platform-service-identity v2 dispatcher authentication. The activation and
worker request share one activation ID; the stored activation records `native`
or `knative` in its `backend` column while retaining the existing public envelope.
Native dispatch does not require Knative readiness or a Knative service.
Non-native selections retain the existing Knative request path. With the alpha
switch off no selection, revision or native configuration is read, and the
existing request, response and activation-write shapes remain unchanged.
Async acceptance, queues, redelivery and retry implementation remain separate.

Configure the dispatcher settings and mounted client secret documented in
[the native adapter](../../contracts/serverless/dispatch-envelope/native-adapter.md).
Synchronous invocation also requires these host-owned settings:

- `NATIVE_EXECUTION_KEY_ID`: active Ed25519 execution signing key ID.
- `NATIVE_EXECUTION_KEY_PATH`: absolute path to its existing read-only secret mount.
- `NATIVE_EXECUTION_POOL_PROFILE`: the configured worker pool/profile identity.
- `NATIVE_EXECUTION_MAX_LIFETIME_SECONDS`: positive maximum execution credential lifetime.

These are execution credential settings, separate from artifact signing. The
verifier uses the mounted signing key's public key and verifies every mapped
grant through the imported credential boundary. Keys and tokens stay in memory;
no request can supply these settings. Missing configuration refuses before worker
transport. Issuer outages retain #2201's retryable 503 activation result; this
synchronous path schedules no retries and never falls back to another adapter.

## Functions pools for named workspaces (beta, non-production)

`NATIVE_WORKER_POOLS_FILE` optionally names a JSON array, mounted by the chart, of at most 8
`{tenantId, workspaceId, workerUrl, audience, poolProfile}` entries (exactly these non-empty
strings). `workerUrl` is HTTPS, or HTTP when its host ends in `.svc` or `.svc.cluster.local` (cluster-internal);
HTTP to any other host is refused, and so are credentials in the address. `audience` may equal `NATIVE_WORKER_AUDIENCE`; forbidden and reserved audiences are
refused. A workspace or a `workerUrl` may appear once. The `NATIVE_WORKER_URL` address and the
workspace it serves (below) count too: an entry naming either one is refused. With the alpha switch on, the file is read at
startup and a wrong one stops the start; restart the control plane to apply a change. Unset, or with
the switch off, nothing changes.

With a file, a native call goes as follows, and never to another workspace's pool:

- a listed tenant and workspace use that entry's `workerUrl`, `audience` and `poolProfile`;
- the workspace named by `tenantId` and `workspaceId` in the `FUNCTIONS_NATIVE_ALPHA_IDS_FILE`
  file keeps using `NATIVE_WORKER_URL`, `NATIVE_WORKER_AUDIENCE` and
  `NATIVE_EXECUTION_POOL_PROFILE`. If that file is unset or unreadable, no workspace does. If it
  changes after startup to name a listed workspace, that workspace has no pool until the conflict
  is removed;
- any other workspace receives `409 NO_FUNCTIONS_POOL`
  ([refusal mapping 1.4.0](../../contracts/serverless/functions-api/refusals.v1.4.md)). Its source builds still succeed, and the
  builds API adds `noFunctionsPool: true` and a `notice`.

Each pool fetches components with its own `sa-alpha-proof-fetcher-<workspaceId>` identity, which
reaches only the tenant and workspace in its token claims.

Apply `apps/control-plane/migrations/003-function-backend-selection.sql` through
the existing control-plane schema startup. For staging verification, snapshot the
public function read, GET its selection, PUT native with that generation, GET the
new generation, then PUT Knative with the new generation. Compare the public read
with the snapshot, including permissions, versions and activation history.
Invocations add activation history normally.

Keep the switch off when deploying to staging until the isolated worker, artifact
and signature delivery, trust root, service identity and mounted execution key
are configured. Verify one allow-listed native invocation and its activation
backend, then a non-selected invocation with backend `knative`. Run
`node --test tests/integration/serverless-native-dispatch.test.mjs` with the
documented real-worker configuration for execution and token verification proof.
An unconfigured worker visibly skips and provides no integration proof.

Rollback by disabling the switch: the API returns 404 before authentication and
selection reads return Knative without querying the table. To revert the merge,
apply `003-function-backend-selection.down.sql`; no other record depends on the
selection table.

## Beta call records and plain settings

Function reads advertise `nativeEngine: true` only for the installation's native
Python path. The console uses that server signal for native ranges, units and
plain settings. Knative Functions retain their existing limit editor and reject
nonempty plain settings with `SETTINGS_REQUIRE_NATIVE_ENGINE` instead of silently
discarding them.

In the non-production native source-build path for all six languages, `execution.environment` accepts up to
32 plain string settings (4 KiB per value, 16 KiB combined values). Settings are compiled into the component
and are **not for secrets**. Names match `[A-Za-z_][A-Za-z0-9_]*`;
names containing SECRET, PASSWORD, TOKEN, KEY or CREDENTIAL are refused.
Redeploying settings queues a source build; the active revision continues serving
its compiled settings until the new build succeeds. A builder that does not support
settings fails the deployment with one sentence naming the language; the active
revision stays unchanged. Updating a setting creates a new version, and rollback
restores that version's settings. Versions without settings restore an empty environment.

Read a setting with `os.environ` in Python, `process.env` in JavaScript and
TypeScript, `os.Getenv` in Go, `System.getenv` in Java, or
`Environment.GetEnvironmentVariable` in .NET. Settings are not for passwords.

## Workspace secrets

A native Function built from source, in any of the six languages, may name at
most 16 secrets of its workspace in `execution.secrets`. Each must exist and be at
least 8 characters long, otherwise the deployment is refused with HTTP 400 and the
name. The version stores names only, and a rollback restores its list. Each name is
one capability grant of the revision and one allowed capability of the call's
execution credential. The source reads a value with `falcone.secret("name")` in
Python (which needs `import falcone`), JavaScript and TypeScript,
`falcone.Secret("name")` in Go (imported from `falcone.local/go-profile/bindings`),
`Falcone.secret("name")` in Java and `Falcone.Secret("name")` in .NET. Without source
builds a native Function cannot name secrets (`SECRETS_NOT_SUPPORTED`). Native secrets are told apart by name only: two
names that would share an environment variable (`api-key`, `api_key`) or take a
reserved one (`node-options`) are accepted, and the alias the API reports for them
is made unique.

A value is read from OpenBao for every request, so a changed value is used by the
next call without a build. A secret that a definition, an active version or an
unfinished build names cannot be deleted (`SECRET_IN_USE` lists the Functions).
If a value cannot be read, the call answers 503 `SECRET_UNAVAILABLE` without the
name. Every read is audited with workspace, Function, version and secret name.

A call of such a version is signed with the credential audience
`falcone-host-capabilities`, lives at most 300 seconds, and its signed credential
is sent to the worker, which presents it to the secret endpoint. Calls of versions
without secrets are unchanged.

An attempt may read secrets only while it is running and before its deadline. The
transaction that records how the call ended (result, error, timeout, cancellation
or lost connection, from the API or a flow step) also ends that right, so it does
not depend on deleting the attempt's row. If that record cannot be written, or the
control plane stops during a call, the right ends at the attempt's deadline. Every
call gets its own attempt. Cancelling a flow run does not stop a Function call
already in progress; that call's right ends with the call or at its deadline.
The endpoint checks the attempt, its deadline and the Function again after the
audit write, immediately before it answers. A request refused by that last check
can therefore leave a read entry in the audit although no value was returned.

A Knative Service records which secret each of its environment variables holds
(`FN_SECRET_REFS`, names only), and a rotation keeps that mapping. A Service
deployed before this record is rewritten only if all kept versions with its source
and variable names map them alike; otherwise the rotation answers 502 with the
Function pending, and deploying the Function again resolves it.

### Secret endpoint and chart requirements

The control plane serves `POST /v1/internal/host-secrets` on its own port and only
when `FUNCTIONS_SECRET_GRANT_PORT` is set, together with the native switches,
OpenBao, `NATIVE_EXECUTION_KEY_ID`, `NATIVE_EXECUTION_KEY_PATH` and
`NATIVE_EXECUTION_MAX_LIFETIME_SECONDS`. The installation must add:

- `FUNCTIONS_SECRET_GRANT_PORT` and that container port on the control plane;
- a cluster-internal Service for the port, with no gateway or ingress route;
- the worker setting `secrets_endpoint`, set to
  `http://<service>.<namespace>.svc.cluster.local:<port>/v1/internal/host-secrets`;
- a NetworkPolicy that admits only the Functions pool pods to that port, and the
  matching pool egress.

The builder and worker must include the secret helper (language matrix revision 15;
revision 18 for Go, Java and .NET).

`execution.limits.timeoutMs` accepts 1000–60000 and `memoryMb` accepts 64–512.
Installation ceilings are `FUNCTIONS_NATIVE_MAX_TIMEOUT_MS` (default 60000) and
`FUNCTIONS_NATIVE_MAX_MEMORY_MB` (default 256). Memory is also capped at the
pinned worker contract’s 256 MiB compatibility ceiling. Effective limits are capped before
storage and again when a configured Function is pinned for its next invocation.
The build policy receives the same limits. Existing rows without plain settings
retain their revision's budgets unless either stored limit is outside the native
range (1000–60000 ms, 64–512 MiB). In that case both budgets are recalculated
from the stored limits and capped by installation and worker ceilings, even
when plain settings are absent. For example, a legacy 120000 ms timeout is
capped at 60000 ms.

Native activation detail includes `revisionId`, `caller`, `workerStatus`, `outcome`
and `error`. The error retains the worker envelope and distinguishes user,
platform, timeout and refused outcomes. Refusals before worker execution have no
revision and are recorded as refused, with empty logs and zero duration.

Stored `payload.flow` identifies a trusted `flow_run` caller with `flowId`,
`runId`, `operationId` (step), and `attemptId`; request bodies cannot set it.
For inner runs, `runId` is the actual run and `rootRunId` identifies the root.
`flowId` is optional: it comes from a local child run row; when absent,
`rootFlowId` records the root flow instead.
The native flow run step inspector links to its latest matching call using a
tenant- and workspace-scoped activation lookup. The link opens the Function page at
`/console/functions?function=<resourceId>&activation=<activationId>`.

Rollback follows the selected backend: existing Knative Functions redeploy
their Knative Service, including Python Functions with the alpha switch enabled.
Native rollback queues a source build with the restored source, limits and plain
settings, including an empty environment for versions without settings. The
previous revision continues serving until that build succeeds. The console's
settings describe the requested build until publication, as with deployment.
