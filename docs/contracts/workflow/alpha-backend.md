# Native workflow backend alpha (#2163)

The single public dispatch seam is `runFlows()` in
`apps/control-plane-executor/src/runtime/server.mjs`: it calls
`flowExecutor.executeFlows(params)`. `createControlPlaneServer({ workflowBackend })`
passes the explicit dependency into that executor call. The Temporal adapter
forwards the original parameters to the existing dispatch unchanged;
`startExecution()` and `getExecution()` in `flow-executor.mjs` retain the existing
Temporal gateway calls. Definition writes, authorization and credential creation
keep their existing implementations.

## Non-production configuration

`FLOWS_NATIVE_ALPHA` defaults to off. With it unset or `false`, configuration does
not select native for new starts. Without a configured native URL, it does not
load a signing key. Keep native connection settings available while recorded native
runs exist. Every new start records Temporal in the backend locator; reads use the
recorded backend. Deploy to falcone-staging with the switch off first and verify the
existing start/status journey. This alpha is not qualified for production; the
administrator's security qualification decision remains open.

To enable the native cohort on a non-production installation, set:

| Setting | Meaning |
| --- | --- |
| `FLOWS_NATIVE_ALPHA=true` | Makes the native adapter available |
| `FLOWS_NATIVE_URL` | Engine HTTPS origin; HTTP is allowed only on loopback for tests |
| `FLOWS_NATIVE_ISSUER` | Configured assertion issuer |
| `FLOWS_NATIVE_AUDIENCE` | Engine assertion audience |
| `FLOWS_NATIVE_CALLER` | Facade service subject |
| `FLOWS_NATIVE_KEY_ID` | Administrator-configured trusted signing key identifier |
| `FLOWS_NATIVE_PRIVATE_KEY_FILE` | Existing mounted Ed25519 PEM key file |
| `FLOWS_NATIVE_PLANS` | JSON array of administrator-owned published plan bindings |

For child task invocations, the control-plane service also needs the existing
`FLOWS_NATIVE_URL`, issuer, audience, caller, key ID and private-key-file settings
above. It uses the scoped native client to verify the child's parent chain before
recording the child's flow and run in activations and audit events. The root run
still supplies authority and the execution credential. Missing engine identity or
an unavailable ancestry lookup refuses the invocation as temporarily unavailable.

Each plan binding supplies `tenantId`, `workspaceId`, `flowId`, numeric `version`
and `compiledPlanHash` (`sha256:` followed by 64 lowercase hexadecimal digits).
Optional `flowRef` supplies the engine's identifier when it differs from `flowId`.
The administrator must publish that exact plan in the engine before enabling the
binding. The array selects the cohort by verified tenant/workspace/flow; it never
accepts a binding from public request fields or headers. The existing definition
store still resolves the published version. Arbitrary native input is unsupported
by the pinned engine contract and is rejected before the engine call.

The engine must independently verify the signed EdDSA assertion against its
configured issuer, audience, caller and public key. Assertions carry only the
verified tenant, workspace and actor, expire after 60 seconds, and are never
persisted. Transport redirects are rejected. No credential material is committed
by this change. Public `/runs` and `/internal/runs` paths return 404 even when the
public server has an upstream proxy configured.

## Routing and scope

Native starts return the existing public receipt shape. Public execution IDs use
the structural `tenant:workspace:flow:native-UUID` form; the separate engine run ID
remains opaque. Enabled deployments persist their binding, scope, flow and version
in `flow_native_runs`, separately from the definition and credential stores.
The tenant/workspace-scoped `flow_backend_locators` table records every new start,
including Temporal starts with the switch off. Its immutable entry and start receipt
commit in one PostgreSQL transaction; keyed HTTP start responses complete their
idempotency reservation in that same transaction before acknowledgement.
Reads never infer the backend from execution ID syntax. Missing locator entries use
Temporal. A recorded native run stays native after cohort removal or switch changes;
if its adapter is unavailable, reads return `WORKFLOW_BACKEND_UNAVAILABLE` (503)
without calling Temporal.

Lists use Temporal by default. `?backend=native` returns only native runs belonging
to the verified tenant, workspace and flow, without a merged cursor. Native cancel,
terminate, retry and signal return 400 `UNSUPPORTED_OPERATION`.

Both wire directions validate against the immutable `v1-alpha2` schema imported
in this directory. GET maps terminal outcomes before running state and retains
legacy null timestamps, input/result and empty history when the engine supplies
no corresponding data. Native output/error is not exposed. A failed GET never
starts a replacement run or falls back to Temporal. Retrying clients should use
bounded exponential backoff and jitter for the same GET. Ambiguous POST transport
failures are generic unavailable errors, never claims of non-commit.

## Engine outages and refusals

Each engine call is attempted once; there is no automatic resend, backoff or
switch to another engine. The same client reconnects on the next request. A
caller can safely repeat a keyed start (`Idempotency-Key`): it reaches the engine
with the same engine key, so a lost answer does not start a second run. This holds
while the caller sends the same key and request and the 24-hour HTTP reservation
has not expired. An unkeyed start, a retry of a run, a changed request or a repeat
after expiry is a new operation.

`tests/support/workflow-engine-errors.mjs` lists every engine reason per
operation with the public status, code and retryability. A contract test fails
when a pinned reason is missing. A 4xx or 5xx answer with a reason or code outside
the list is `WORKFLOW_BACKEND_INVALID_RESPONSE` (502) without the engine's text. A
5xx answer with a listed reason, with none, or with a body that is not JSON is
`WORKFLOW_BACKEND_UNAVAILABLE` (503).

Deploy only to falcone-staging. With the switch off, start and read a flow and verify
its locator says `temporal`. To roll back, disable new native starts. Keep locator
writes until the cohort has moved back and existing native runs have ended.

## Review and validation

For the pull request, name `server.mjs:runFlows()` as the public dispatch seam and
`flow-executor.mjs:startExecution/getExecution` as the existing Temporal call sites.

`tests/unit/workflow-backend.test.mjs` and
`tests/contracts/workflow-backend.contract.test.mjs` run under `pnpm test:unit` and
`pnpm test:contracts`. They exercise the public server with a real HTTP stub engine,
pinned wire fixtures, signed verified identity, forged scope, verification refusal,
internal-route isolation, legacy gateway arguments, native status and unsupported
operations. The discovery regression forces each new suite to fail and asserts
the root command exits non-zero. PostgreSQL routing storage is tested in an
isolated disposable schema when `DATABASE_URL` is available.

### RC 1 run time limit

The staging engine emits `RUN_TIMEOUT` for the whole-run deadline, with an empty
`nodeId`. This is separate from task and approval deadlines. Falcone displays the
translated run-time-limit sentence for this code and preserves the original error
beside the failure handler result.

Verified against supplied staging engine commit
`ca990cbb0c292e2b5a636cf50f456ad0b17d2638`, in its
`packages/engine/src/graph/index.ts` deadline transition and
`packages/engine/src/graph/lifecycle.test.ts` (the #469/#470 RC 1 behavior).

Sub-flow publication acquires the workspace reference advisory lock and locks the
parent and directly referenced flow rows in flow-id order before resolving and
pinning immutable versions and plan hashes. Deletion takes the same workspace lock
and queries published versions once, grouping users by flow. PostgreSQL regression
tests cover both publication and deletion winning the race.
