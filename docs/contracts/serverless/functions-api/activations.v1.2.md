# Committed activation API 1.2.0

`openapi.v1.2.yaml` retains all 1.1.0 operations and schemas unchanged. The frozen
1.0.0 and refusal-only 1.1.0 artifacts remain intact. This compatible revision
adds operations and schemas; it does not change any existing property or enum.

- `POST /v1/functions/actions/{resourceId}/async-invocations` returns 202 with
  `activationId` only after committed acceptance. It uses the existing
  `Idempotency-Key` contract and accepts function parameters as a JSON object.
- `GET /v1/functions/activations/{activationId}` returns status and, for terminal
  states (`succeeded`, `failed`, `timed_out`, `cancelled`), result. Accepted and
  running activations have no result. A terminal null result is explicit.
- `LegacyInvocationResponse` reuses the inventory's frozen runtime schema,
  including its legacy errors. Existing synchronous routes are unchanged.
  The existing public `ErrorResponse` envelope is also unchanged.

`activations.v1.2.json` contains the new response fixtures. Contract tests read
all legacy fixtures directly from `contract-inventory/v1`, without copying or
editing them, and reject missing required envelope fields.

## Handler integration boundary

`apps/control-plane/src/functions/activation-handlers.mjs` exports
`createActivationHandlers({ admission, activations })`. The handlers return the
control-plane `{ statusCode, body }` response shape. Transport integration and
port wiring belong to INV-01.t3; these new operations are not registered in the
legacy transport by this revision.

The transport must pass verified `{ tenant_id, workspace_id }` as the second
handler argument, separately from request parameters. Request path, query,
body and headers never establish scope. The retrieval port is
`activations.find({ tenant_id, workspace_id, activation_id })`, returning a stored
record with those ownership fields, `status`, and terminal `result`, or null.
The handler checks ownership again before exposing a record. Missing and
cross-scope records use the same not-found envelope for equal request context.
Without a retrieval port, every scoped lookup returns not-found.

The admission port is an async function accepting
`{ context, idempotencyKey, payload }`. Its promise resolves to the activation ID
only after commit, matching `acceptActivation({ store, ...arguments })` from
STO-03. Rejection, commit failure, invalid acceptance and missing configuration
produce an error without an activation ID. No acceptance or dispatch persistence
is implemented here. Request IDs and timestamps are generated per response;
correlation IDs are supplied by the transport's normal validated request context.
