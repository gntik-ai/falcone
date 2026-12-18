# Standalone native adapter

`apps/control-plane/serverless-native-dispatch.mjs` has no production caller.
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
wrong-audience credentials. Tokens remain in memory. Controlled conformance tests
use all twelve pinned #2143 fixtures and production `invokeKnative` against the
real legacy listener; worker responses alone are controlled in those tests.
