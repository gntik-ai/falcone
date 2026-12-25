# Flow-run storage and Events steps (beta, non-production)

Native flow steps use these control-plane routes, all with POST and JSON:

| Step | Route |
| --- | --- |
| `storage.put` | `/v1/internal/flow-runs/{runId}/storage-put` |
| `storage.get` | `/v1/internal/flow-runs/{runId}/storage-get` |
| `events.publish` | `/v1/internal/flow-runs/{runId}/events-publish` |

The body is `{operationId, attemptId, params}`. The operation and attempt identifiers
are nonempty strings of at most 256 characters. Unknown envelope fields are refused.
The assertion, exact body hash, active-run admission wait, non-production gate and
all issuer, audience, caller and key settings are shared with
[Function invocation](flow-function-invocation.md). No new setting or user token is used.
The worker uses its existing `INVOKE_URL` and `INVOKE_AUDIENCE` configuration and holds
no storage or Kafka credentials.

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
