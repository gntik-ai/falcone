# Native adapter

`apps/control-plane/synchronous-native-invoke.mjs` consumes the unchanged
`apps/control-plane/serverless-native-dispatch.mjs` adapter for authorized,
allow-listed synchronous invocations in the non-production alpha.
It accepts the revision reader's `{revision, projection}` result plus a pinned
`selection_generation`, invoke `{parameters}`, and verified execution context
`{credential, activation_id, attempt_id, attempt_number, deadline, invocation}`.
Selection generation stays in the caller's snapshot; the pinned worker v1 schema
has no selection-generation field. The adapter does not select or admit revisions.

`buildNativeDispatch` validates its internal envelope and the embedded imported
execute request. Worker grants retain interface version 0.2.0; execution credential
grants retain their contract's 0.1.0 version. Parameters default `__ow_path` to `/`.
The worker response's activation, attempt and complete runtime identity must match
on every HTTP status. Handler bodies become the existing synchronous result;
worker refusals preserve their code, detail and retryability. A handler failure
(`execution_failed` with reason `handler_failed`) maps to the legacy handler error
body, as required by the pinned execution-error and missing-main cases. Authentication
refusals before protocol execution map to the existing runtime HTTP error.

`createNativeDispatcher` takes one configured worker execute URL and dispatcher
identity configuration `{tokenUrl, clientId, clientSecretFile, audience}`. The token
endpoint uses HTTPS and client credentials with an explicit worker audience.
Provision the client secret through OpenBao and existing External Secrets, reference
it by Secret name, and mount it read-only at `clientSecretFile` (an absolute path).
Never supply its value in environment configuration. The module reads it for each
token request, clears the read buffer, and does not cache or log credentials.
No deployment or credential provisioning is included here.

## Real worker verification

Run `node --test tests/integration/serverless-native-dispatch.test.mjs`.
Without `NATIVE_WORKER_URL` the test visibly skips. When explicitly configured,
connection or setup failures fail; they never prove authentication refusal.
Provide the following configuration through the test environment:

- `NATIVE_WORKER_URL`: the configured worker execute endpoint.
- `NATIVE_WORKER_FIXTURE`: a JSON file with `snapshot`, `input`, `context` as above
  and `expectedResult`. Its pinned artifact must be available to the worker;
  engine, profile, grants, deadline and execution claims must be valid there.
- `NATIVE_DISPATCHER_TOKEN_URL`, `NATIVE_DISPATCHER_CLIENT_ID`, and
  `NATIVE_DISPATCHER_SECRET_FILE`: the trusted issuer endpoint, dispatcher client
  identifier and existing read-only credential mount path.
- `NATIVE_WORKER_AUDIENCE`: the worker's bound audience.
- `NATIVE_WORKER_WRONG_AUDIENCE`: another provisioned callee audience for which the
  issuer can issue a signed token to this dispatcher, distinct from the worker.

The test uses real token acquisition and dispatch, checks the real artifact result,
and requires HTTP 401 or 403 from the worker for missing, malformed, unsigned and
wrong-audience credentials. The wrong-audience case obtains its signed credential
directly from the issuer and sends it directly to the worker, preserving the
adapter’s local audience guard. Tokens remain in memory. Controlled conformance tests
use all twelve pinned #2143 fixtures and production `invokeKnative` against the
real legacy listener; worker responses alone are controlled in those tests.

## Configuration and token handling (#2199)

`createNativeDispatcherFromEnv` reads nothing and returns `null` unless
`FUNCTIONS_NATIVE_ALPHA` is `true`. With it on, `NATIVE_WORKER_URL`,
`NATIVE_DISPATCHER_TOKEN_URL`, `NATIVE_DISPATCHER_CLIENT_ID`,
`NATIVE_DISPATCHER_SECRET_FILE`, `NATIVE_WORKER_AUDIENCE` and the four role-specific
reserved-audience bindings `NATIVE_ADMISSION_AUDIENCE`, `NATIVE_OCI_SHIM_AUDIENCE`,
`NATIVE_IMAGE_INTAKE_AUDIENCE` and `NATIVE_IMAGE_ASSEMBLER_AUDIENCE` are all required
(nonblank; the worker audience must differ from each of them, else
`INVALID_DISPATCHER_CONFIGURATION` with no issuer or worker call); a
missing one fails closed (`INVALID_DISPATCHER_CONFIGURATION`) before any worker call.
The audience may not be the admission or a reserved OCI audience of
`platform-service-identity-v2.md`. The token (client credentials, worker audience
only) is cached in memory until shortly before expiry and sent as bearer on every
worker execute. The adapter has no cancel call, so none sends a token; a future one
must use the same source. No issuer setting exists: the token URL is the existing one.

An issuer refusal or unreachable issuer returns the adapter failure shape
`{status: 'failure', class: 'retryable', result: {error: 'DISPATCHER_TOKEN_UNAVAILABLE', retryable: true}, logs: [], durationMs, statusCode: 503}`
with zero worker calls. It does not use the worker codes `worker_lost` or `busy`.
Configuration refusals remain `INVALID_DISPATCHER_CONFIGURATION`, non-retryable,
with no issuer or worker calls. Issuer timeouts retain the existing
`NATIVE_DISPATCH_FAILED` response with status 504 and no retry marker. A token-acquisition failure
(other than a configuration or issued-token refusal) also carries a non-enumerable `notDispatched`
property, so an in-process caller can tell that no worker call was made.

### Needed from gntik-ai/falcone-charts (not done here)

- Keycloak confidential client with service account (client credentials only), id =
  `NATIVE_DISPATCHER_CLIENT_ID`; its `azp` is the dispatcher identity in v2.
- Audience mapper adding only the v2 worker audience (= `NATIVE_WORKER_AUDIENCE`).
- Dispatcher client secret as a mounted Secret at `NATIVE_DISPATCHER_SECRET_FILE`.
- Staging values: `NATIVE_DISPATCHER_TOKEN_URL`, `NATIVE_DISPATCHER_CLIENT_ID`,
  `NATIVE_WORKER_AUDIENCE`, `NATIVE_DISPATCHER_SECRET_FILE`, `NATIVE_WORKER_URL`, and the
  deployment's audience bindings `NATIVE_ADMISSION_AUDIENCE`, `NATIVE_OCI_SHIM_AUDIENCE`,
  `NATIVE_IMAGE_INTAKE_AUDIENCE`, `NATIVE_IMAGE_ASSEMBLER_AUDIENCE`.

## Waiting for native worker capacity

The dispatcher sends the identical execution envelope again after a validated
`busy / at_capacity` protocol refusal, a bare HTTP 503 busy refusal, or a connection
that was never established (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`,
`UND_ERR_CONNECT_TIMEOUT`). Activation and attempt identities remain unchanged.
Pauses grow from 100 ms to 1 s with jitter, for at most 30 s and never past the
call deadline. Dispatcher bearer tokens are renewed when needed during this wait.
HTTP 401/403 refusals whose body is not a protocol `result` are also retried with
a fresh dispatcher token and the same pauses. Their separate 10 s window starts
at the first authentication refusal and ends when the worker stops refusing
authentication; it does not shorten subsequent capacity or connection retries.
All retries remain within the overall 30 s limit, call deadline, `startWithinMs`
and `mayStart` gate. Exhausted authentication refusals yield
`502 NATIVE_WORKER_AUTH_FAILED`. Each refusal emits a
`native_worker_auth_refused` log line with `pool`, HTTP `status`, and `reason`
only when it is `service_identity_denied` or `pool_scope_mismatch`; tokens and
worker bodies are never logged. A protocol `result` is never retried as an
authentication refusal.

Resets, response timeouts, invalid results and all other failures are never retried:
the Function may have run. Exhausted capacity or an unreachable worker yields
`503 POOL_AT_CAPACITY` with `retryable: true` for a flow step. Direct calls receive
`503 busy`, reason `at_capacity`, `retryable: true`, and `Retry-After: 1`, recorded
as refused.

## Worker engine negotiation

For stored engines 49.0.5 and 48.0.12, dispatch starts with the accepted engine
remembered for that pool address, or the stored engine when none is remembered.
Only HTTP 400 with a validated failure envelope whose nested result has status 400,
code `invalid_request` and reason `engine_version_mismatch` switches to the other
engine. Successful guest output containing these fields never triggers negotiation.
The response identity is checked against the engine sent. Refusals never teach the
bounded per-process pool cache a version; only success, execution failure and timeout answers do.
The stored revision, manifest, digest and signature remain unchanged.

Resends preserve activation, attempt and deadline and count as one logical call.
They use the existing pauses and recheck deadline, start limits and `mayStart`.
Each exact engine refusal alternates to the other known version, including when
mixed pods behind one address refuse both versions. Negotiation ends ten seconds
after the first engine refusal, or earlier at the call deadline or existing start
limit. Pauses are capped so no resend starts after that window. Exhaustion means nothing ran: direct calls return retryable
`503 NATIVE_WORKER_ENGINE_UNAVAILABLE`, reason `engine_version_mismatch`, with
`Retry-After: 1`; background calls and flow steps wait within their existing limits.
A lost response after a resend still means the call may have run.
