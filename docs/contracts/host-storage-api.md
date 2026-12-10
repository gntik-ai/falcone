# Host storage API contract

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

Contract ID: `ctr-host-storage-api`

Version: `1`

Consumers bind to this contract ID and version. Changes to v1 requirements require a new version and a corresponding contract test update.

## Transport and scope

Transport: in-cluster HTTP only.

Each call carries either an execution credential presented by the worker host layer or the trusted OCI shim's capability proxy, or a build credential presented by the trusted compiler.
The same operation set applies to Wasm and OCI.
Tenant, workspace, and key prefix are derived only from the verified credential.
Audited decisions record `runtime_mode` from the verified credential.
The service selects the physical bucket internally from the verified scope and its configuration.

The Request tables are exhaustive. Unknown request fields are rejected.
A key is relative to the credential-derived key prefix. Upload IDs, part receipts, digests, references and checkpoint IDs are resolved and authorized within the credential-derived scope.
A multipart session binds the initiating scope, key and expected checksum. Parts are staged until successful completion verifies the assembled checksum and publishes the object.
SHA-256 digests are 64 lowercase hexadecimal characters. Writes verify checksums before publishing objects.

## Capability grants

Grants are checked before any backend call. A missing required grant returns `missing-grant`.
An operation requires the named permission below within the verified storage grant and must satisfy that grant's scope.
These names identify operation permissions for this API. The host resolves them from verified credential context and defaults to denial when a permission is absent.
The [execution credential](serverless/execution-credential/README.md) and [capability grants](serverless/capability-grants/README.md) contracts govern credential and grant declaration formats.
Issuing a signed URL also requires the grant for the operation the URL authorizes.

| Operation | Required capability grant |
| --- | --- |
| `object-upload` | `storage.object-upload` |
| `object-download` | `storage.object-download` |
| `multipart-initiate` | `storage.multipart-initiate` |
| `multipart-upload-part` | `storage.multipart-upload-part` |
| `multipart-complete` | `storage.multipart-complete` |
| `multipart-abort` | `storage.multipart-abort` |
| `signed-url-issue` | `storage.signed-url-issue` |
| `checksum-verify` | `storage.checksum-verify` |
| `artifact-fetch-by-digest` | `storage.artifact-fetch-by-digest` |
| `payload-reference` | `storage.payload-reference` |
| `checkpoint-read` | `storage.checkpoint-read` |
| `checkpoint-write` | `storage.checkpoint-write` |

## Errors

| Condition | Code |
| --- | --- |
| not-found | `denied` |
| guessed key | `denied` |
| traversal | `denied` |
| encoded separator | `denied` |
| out-of-prefix signed-URL | `denied` |
| missing grant | `missing-grant` |
| size limit | `size-limit` |
| deadline | `deadline` |
| cancelled | `cancelled` |

Every `denied` response is audited and has the same caller-visible shape and HTTP status (403).
Only references authorized by the verified scope may resolve. An unauthorized guess and a missing object produce the same denial.
The response contains the error code and, for writes, the write disposition where applicable.
Internal audit details stay within the service. Missing grants are also audited.
The size-limit code applies to payloads exceeding an applicable transfer size limit. Crossing a host buffer bound triggers streaming.

## Deadlines and cancellation

Each operation has a host-call deadline capped by the verified execution or build deadline and credential expiry.
The deadline covers the entire request and response stream. Expiry returns `deadline`.

In-flight calls abort within 1000 ms of cancellation or deadline expiry.
The host stops forwarding data and propagates abort to the backend within this bound.
Explicit cancellation returns `cancelled` when the caller can still receive a response.

Writes report exactly one disposition: `committed`, `not-committed`, or `uncertain`.
A confirmed durable mutation is committed. A confirmed absence of the requested mutation is not-committed.
If the host cannot establish whether the mutation took effect, it reports uncertain for reconciliation before retry.
A cancelled multipart upload is aborted and staged parts are discarded. Abort preserves an object already published by a racing completion.
No partial checkpoint is ever exposed. A reader sees the previous committed version or the complete new version.

## Signed URL constraints

Maximum signed URL lifetime: 300 seconds.
Expiry is also capped by the authorizing credential expiry and execution or build deadline.
Signed URLs bind scope, operation, key, and checksum.
The URL authorizes exactly the bound transfer and the checksum must be enforced during use.

## Retention classes

The host assigns retention from trusted reference state. A digest remains protected while any applicable retention class protects it.

| Class | Retained while |
| --- | --- |
| `workflow-pinned-artifact` | A workflow pins the artifact digest. |
| `rollback-protected-artifact` | A revision eligible for rollback references the artifact digest. |
| `live-payload-result` | A live payload or result reference requires the object. |
| `resumable-checkpoint` | The job remains eligible to resume from the checkpoint. |
| `trusted-cache` | Trusted cache policy keeps the entry valid. |
| `catalog-base` | Any catalog entry or revision references the digest. |

## Operations

Buffer bounds apply per call to the combined request and response data held in host memory, including metadata and staging buffers.

### object-upload

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative object key. |
| `checksum` | Expected SHA-256 digest. |
| `body` | Object byte stream. |

#### Response

Verified checksum and write disposition.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the upload and report the write disposition.

### object-download

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative object key. |

#### Response

Object byte stream and stored checksum.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### multipart-initiate

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative object key. |
| `checksum` | Expected SHA-256 digest of the complete object. |

#### Response

Opaque upload ID and write disposition.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 8192 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Abort the multipart session and discard staged parts. Report the write disposition.

### multipart-upload-part

#### Request

| Field | Meaning |
| --- | --- |
| `upload_id` | Opaque upload ID. |
| `part_number` | Positive integer part number. |
| `checksum` | Expected SHA-256 digest of this part. |
| `body` | Part byte stream. |

#### Response

Opaque part receipt, verified checksum and write disposition.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Abort the multipart session and discard staged parts. Report the write disposition.

### multipart-complete

#### Request

| Field | Meaning |
| --- | --- |
| `upload_id` | Opaque upload ID. |
| `parts` | Ordered stream of part numbers and corresponding receipts. |

#### Response

Verified checksum of the assembled object and write disposition.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Abort the multipart session and discard staged parts. Report the write disposition.

### multipart-abort

#### Request

| Field | Meaning |
| --- | --- |
| `upload_id` | Opaque upload ID. |

#### Response

Write disposition for discarding staged parts and closing the session.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 8192 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Abort the multipart session and discard staged parts. Report the write disposition.

### signed-url-issue

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative object key. |
| `operation` | Either `object-upload` or `object-download`. |
| `checksum` | Expected SHA-256 digest. |
| `lifetime_seconds` | Requested positive integer lifetime in seconds. |

#### Response

Signed URL and UTC expiry timestamp.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 8192 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### checksum-verify

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative object key. |
| `checksum` | Expected SHA-256 digest. |

#### Response

Boolean indicating whether the SHA-256 digest matches.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### artifact-fetch-by-digest

#### Request

| Field | Meaning |
| --- | --- |
| `digest` | Expected SHA-256 digest of the artifact. |

#### Response

Verified digest and artifact byte stream.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### payload-reference

#### Request

| Field | Meaning |
| --- | --- |
| `key` | Relative key of a live payload or result. |
| `checksum` | Expected SHA-256 digest. |

#### Response

Opaque reference for the authorized object and checksum. Dereferencing requires a fresh scope and grant check.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 8192 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### checkpoint-read

#### Request

| Field | Meaning |
| --- | --- |
| `checkpoint_id` | Opaque checkpoint identifier authorized for the current invocation. |

#### Response

Checkpoint byte stream and stored checksum from one committed version.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Stop the operation and release its resources.

### checkpoint-write

#### Request

| Field | Meaning |
| --- | --- |
| `checkpoint_id` | Opaque checkpoint identifier authorized for the current invocation. |
| `checksum` | Expected SHA-256 digest. |
| `body` | Checkpoint byte stream. |

#### Response

Verified checksum and write disposition. Publication is atomic after checksum verification.

#### Errors

The common error codes apply.

#### Limits

Maximum buffered host bytes: 65536 bytes.
Request or response data beyond this bound is streamed, never buffered.

#### Timeout

The host-call deadline applies.

#### Cancellation

The common abort bound applies. Discard unpublished data and report the write disposition.
