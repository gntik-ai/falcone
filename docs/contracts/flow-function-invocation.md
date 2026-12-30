# Flow-run Function invocation (beta, non-production)

A step of a published flow, running on the Falcone native flow worker, calls a Function of the
flow's own workspace. A published flow acts with its workspace's authority: publishing needs a write
role, and starting is checked and counted. The step may call Functions of the flow's own tenant and
workspace and nothing else. The control plane decides this from its own database, never from the
request.

```http
POST /v1/internal/flow-runs/{runId}/function-invocations
Authorization: Bearer <assertion>
Content-Type: application/json

{"operationId": "...", "attemptId": "...", "actionId": "...", "params": {}}
```

No user token is accepted or needed. `operationId`, `attemptId` and `actionId` are strings of 1 to
256 characters; `params` is an object (default `{}`) passed to the Function as its input. Other
fields are refused. The assertion is verified against the exact body bytes before they are parsed, so
an invalid assertion is `401` whatever the body holds, and an authenticated body that is not such a
JSON object is `400 INVALID_REQUEST`. The public invocation route and its permission check are unchanged.

## Settings

The route answers `404 NO_ROUTE` unless `FUNCTIONS_INSTALLATION_SCOPE=non-production` and all of
these are set:

| Setting | Meaning |
| --- | --- |
| `FLOW_FUNCTIONS_ISSUER` | Required `iss` |
| `FLOW_FUNCTIONS_AUDIENCE` | Required `aud` (a single string) |
| `FLOW_FUNCTIONS_CALLER` | Required `sub` |
| `FLOW_FUNCTIONS_KEY_ID` | Required header `kid` |
| `FLOW_FUNCTIONS_PUBLIC_KEY_FILE` | PEM Ed25519 public key, read on every request |

## Assertion

A compact JWS with header `{"alg":"EdDSA","typ":"JWT","kid":...}` and claims `iss`, `aud`, `sub`,
`tenantId`, `workspaceId`, `runId`, `iat`, `nbf`, `exp`, `jti` and `bodySha256` (lower-case hex
SHA-256 of the exact request body bytes). `iat`, `nbf` and `exp` are integer seconds. The lifetime is
at most 60 seconds. `iat` and `nbf` tolerate 5 seconds of clock difference; `exp` tolerates none.
`runId` equals the `runId` in the path. The optional `taskRunId` claim identifies the
actual inner run executing the step; without it, the actual run is `runId`.

Any failure of these checks is `401 INVALID_FLOW_ASSERTION`, with one same answer. The body hash and
run binding stop an assertion from being reused for another body or run. `jti` is not recorded: the
same request can be replayed until the assertion expires.

## Authority

The run is active when `flow_native_runs` has a row with this `runId`, tenant and workspace, and that
run's `flow_execution_credentials` row has not expired. Otherwise the answer is
`403 FLOW_RUN_NOT_ACTIVE`, the same for an unknown run and for another tenant's run.

Both run ids come from the engine task lease and are trusted through the worker signature;
the control plane does not query the engine for ancestry. The root must remain active in the
claimed tenant and workspace. An optional `flow_native_runs` row for `taskRunId` supplies its
flow id. If that row belongs to another tenant or workspace, admission fails with
`403 FLOW_RUN_SCOPE_MISMATCH`. A missing row never prevents admission.

A start records the run only after the engine has accepted it, so the first step can call before
that. While a native start of the same workspace is in flight (an unbound execution credential at
most 30 seconds old), a run that is not yet active is looked up again for at most 15 seconds before
it is refused. With no start in flight the refusal is immediate. The assertion must be valid when
the request arrives; it is not checked again when the call finishes. The caller's wait must cover the 15-second admission wait plus the Function's deadline
and may outlast the assertion's lifetime.

The Function is looked up by `actionId` within that tenant and workspace; anything else is
`404 ACTION_NOT_FOUND`. It then runs exactly as a public invocation does after its permission check
(pin, native or Knative dispatch, time limit, activation record). The caller given to the Function is
the run's tenant and workspace, principal `flow:<flowId>`, actor type `service_account` and roles
`["workspace_service_account"]`.

A Knative Function receives the caller as verified claims in `context`. A native Function receives it
in `params.__ow_headers` as `x-falcone-tenant-id`, `x-falcone-workspace-id`,
`x-falcone-principal`, `x-falcone-actor-type` and `x-falcone-roles` (comma-separated). On every
native dispatch, including public invocations, `x-falcone-*` entries supplied in the parameters are
removed, so only the control plane can set them. A public invocation adds none.

## Answers

`200`:

```json
{"status": "success", "activationId": "act_...", "result": {}, "error": null}
```

`status` is `success`, `error` or `timeout`. A native dispatcher that cannot obtain its token (refusal,
transport failure or issuer timeout) has called no Function: the answer is the retryable
`503 GW_ADMISSION_UNAVAILABLE`, not a `timeout`. `result` is set only on success; otherwise `error` holds
the failure the runtime reported.

Refusals are `{"code", "message", "retryable"}`:

| Status | Code | Retryable |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | no |
| 401 | `INVALID_FLOW_ASSERTION` | no |
| 403 | `FLOW_RUN_NOT_ACTIVE`, `FLOW_RUN_SCOPE_MISMATCH` | no |
| 404 | `ACTION_NOT_FOUND`, `GW_REVISION_UNAVAILABLE` | no |
| 403 | `GW_OCI_NOT_AUTHORIZED` | no |
| 409 | `NO_FUNCTIONS_POOL`, `FUNCTION_NOT_BUILT` | no |
| 501 | `FUNCTIONS_DISABLED` | no |
| 503 | `REVISION_STARTING` (with `Retry-After`) | yes |
| 500, 503 | `GW_ADMISSION_UNAVAILABLE` | yes |
| 503 | `KNATIVE_UNAVAILABLE` | yes |
| 503 | `POOL_AT_CAPACITY` | yes |
| 500 | `INVOCATION_FAILED` (the Function may have run) | no |

## Records

The activation (`fn_activations.payload.flow`) and the audit event
`workspace.function.flow-invoke` record the operation and attempt,
with the actual `runId` and, for an inner run, `rootRunId`. When a local child row
exists, `flowId` is the child flow. Otherwise `flowId` is omitted and `rootFlowId`
records the root flow; the root flow is never used as the child flow. An audit event is written
once the root run is confirmed active; earlier refusals have no trusted tenant to attribute it to.
Assertions and inputs are not written to logs or audit records.

The [storage and Events step routes](flow-resource-steps.md) share this assertion,
active-run check and settings.

## Waiting for native worker readiness and capacity

The dispatcher sends the identical execution envelope again only after a validated
`busy / at_capacity` protocol refusal, a validated
`execution_failed / artifact_unavailable` result, a bare HTTP 503 busy refusal, or a connection
that was never established (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`,
`UND_ERR_CONNECT_TIMEOUT`). Activation and attempt identities remain unchanged.
Pauses grow from 100 ms to 1 s with jitter, for at most 30 s and never past the
call deadline. Dispatcher bearer tokens are renewed when needed during this wait.
Resets, response timeouts, invalid results and all other failures are never retried:
the Function may have run. Exhausted capacity or an unreachable worker yields
`503 POOL_AT_CAPACITY` with `retryable: true` for a flow step. Direct calls receive
`503 busy`, reason `at_capacity`, `retryable: true`, and `Retry-After: 1`, recorded
as refused. If the last refusal is `artifact_unavailable`, the answer is
`503 REVISION_STARTING`, reason `artifact_unavailable`, `retryable: true`, and
`Retry-After: 2`, with no failed activation stored. These readiness and capacity
refusals share one wait bound, retaining the same revision, input and activation;
the last refusal determines the answer when the bound is reached.
