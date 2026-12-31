# Flow-run storage, Events and document steps (beta, non-production)

Native flow steps use these control-plane routes, all with POST and JSON:

| Step | Route |
| --- | --- |
| `storage.put` | `/v1/internal/flow-runs/{runId}/storage-put` |
| `storage.get` | `/v1/internal/flow-runs/{runId}/storage-get` |
| `db.query` (`engine: "mongo"`) | `/v1/internal/flow-runs/{runId}/mongo-query` |
| `events.publish` | `/v1/internal/flow-runs/{runId}/events-publish` |

The body is `{operationId, attemptId, params}`. The operation and attempt identifiers
are nonempty strings of at most 256 characters. The MongoDB envelope also carries
a positive integer `attempt` (default 1).
Unknown envelope fields are refused.
The assertion, exact body hash, active-run admission wait, non-production gate and
all issuer, audience, caller and key settings are shared with
[Function invocation](flow-function-invocation.md). No new setting or user token is used.
The worker uses its existing `INVOKE_URL` and `INVOKE_AUDIENCE` configuration and holds
no storage, Kafka or MongoDB credentials.

The run's persisted scope determines authority. The caller is `flow:<flowId>`, actor
type `service_account`, with role `workspace_service_account`. A bucket outside that
tenant and workspace is `404 BUCKET_NOT_FOUND`; a topic outside it is
`404 TOPIC_NOT_FOUND`, just like a missing resource. Topics are the workspace Events
inventory entries, selected by exact name or resource id. Unknown, ended and foreign
runs receive the shared `403 FLOW_RUN_NOT_ACTIVE`. Wrong signatures and changed
body bytes receive `401 INVALID_FLOW_ASSERTION` before parsing or resource access.

`storage.put` params are `{bucketId, objectKey, body, contentType?}`, with base64
bytes in `body`; `bucketId` is the bucket name used by the storage API. The answer is
`{status: "success", objectKey, etag: null}`. `storage.get` params are
`{bucketId, objectKey}`; its answer is `{status: "success", objectKey, body,
contentType}`, with base64 bytes in `body`. Both reuse the storage handlers' key
validation, byte admission, limits and quota. Multipart uploads are excluded.

`events.publish` params are `{topic, messages: [{key?, value}]}` with a nonempty
array and non-null values. Each message goes through the existing Events publish
handler into the mapped physical topic. An object value is JSON encoded; a string
is sent unchanged. The answer is `{status: "success", topic, published}`. A failure
may follow a partially published batch; delivery is at least once.

The existing step input/output payload limits remain 2 MiB; native task output is
also bounded by the existing 1 MiB engine report limit. Successful responses are
HTTP 200. Refusals carry `{code, message, retryable}`; the worker preserves code
and retryable and discards potentially sensitive error text. An unclear transport
or response outcome is `STORAGE_GET_OUTCOME_UNKNOWN` or
`STORAGE_PUT_OUTCOME_UNKNOWN`, retryable because repeating a read or overwriting
the same object is safe. `EVENTS_PUBLISH_OUTCOME_UNKNOWN` is non-retryable by
default; an explicit engine step retry policy can opt into repeating it. The
worker never retries a request itself.

Audit records (`workspace.flow.resource-step`) use the existing route audit path and trusted run scope, naming the
flow, run, operation and attempt. Assertions, object content and message payloads
are excluded from audit records.

## AI text completions

`llm.complete` uses `POST /v1/internal/flow-runs/{runId}/ai-completions`, with the
same settings, signed assertion, exact body binding, active-run checks and body
size limit as Function invocation. Its body is `{operationId, attemptId, params}`.
Params accept `connectionId`, `model`, `messages`, `prompt`, `system`, `maxTokens`,
`temperature`, `responseFormat` and `promptCache`. Optional `invocation` contains
`executionId`, `runId`, `nodeId`, `activityId` and `attempt`: identifiers must be
nonempty strings up to 256 characters and attempt a positive safe integer.
`executionId` must match the verified root run; `runId` may name a child run.
These dimensions preserve usage attribution and request/attempt de-duplication.
Tenant and workspace authority come only from the verified run. A conflicting
scope or execution ID is `403 FORBIDDEN`; malformed input is `400 INVALID_REQUEST`.

The control plane resolves provider keys from workspace secrets and reuses the
LLM executor's model allow-list, endpoint guard, budget and usage ledger. HTTP 200
returns the executor completion, including `content` and `usage`. The worker never
receives provider keys. Missing providers, unresolved secrets and disallowed models
retain `LLM_PROVIDER_MISSING`, `LLM_PROVIDER_SECRET_UNRESOLVED` and
`MODEL_NOT_ALLOWED`, all non-retryable. Provider 429, 502, 503 and 504 refusals may
be retried, except `LLM_PROVIDER_RESPONSE_INVALID`: a successful provider response
may already be billed. Network or body transport failures become non-retryable
`LLM_COMPLETION_OUTCOME_UNKNOWN`; the worker never repeats the call itself.
Cancellation follows the task lease and abort signal, without an extra fixed AI
deadline. Logs contain only run, operation and attempt identifiers and error codes,
never assertions, keys, prompts, answers or provider error messages.
`llm.batch` and Temporal execution are unchanged.

MongoDB queries return `{status: "success", result}` with the same result and input
fields as the document API executor. Only `list`, `get`, `insert`, `update`,
`replace` and `delete` are accepted. Tenant and workspace fields cannot override the
verified run. Every query and write uses both scope stamps. Publication requires a
literal operation and a configured `MONGO_URI` or `MONGO_HOST`; absence at either
publication or execution is `NATIVE_MONGO_UNAVAILABLE` with the message
"This installation has no document database".

Writes reserve `(tenant, workspace, task run, operation)` durably in PostgreSQL
before contacting MongoDB. This also detects repeats with the same attempt id.
No documents or credentials are stored in that reservation. Inserts without `_id`
use a string derived from that scope, stable across attempts and distinct for loop
items (whose operation ids differ). A duplicate derived id succeeds only when the
scoped document exists. Explicit ids always return `MONGO_CONFLICT` on duplicates.
Deletions can repeat and return success even when nothing remains. Only updates
using `$set`/`$unset` repeat after an unknown result; upserts additionally require a
fixed `documentId`. A repeated update or replacement with no match returns
`MONGO_OUTCOME_UNKNOWN`, because an earlier attempt may have changed the filter.
Unsafe updates are refused on a repeated reservation or worker attempt with the
same non-retryable code. The worker also reports uncertain transport responses
as non-retryable for those updates, as it does for Events publication.
