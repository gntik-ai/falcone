# ctr-worker-execution-api v1

Contract: ctr-worker-execution-api
Version: 1

This is the Wasm-worker execution API of RUN-01 (FR-RUN-01, FR-RUN-02), the early provider of
`ctr-worker-execution-api` under ADR 0010 D1. `worker/src/api` defines the messages and their
parsers; `worker/src/server` serves them over HTTP on two pod-local listeners (see
[Transport](#transport-two-pod-local-listeners)) and drives the engine harness. Dispatcher
identity adopts INV-01's **platform-service-identity v2** from `gntik-ai/falcone`,
commit `1e7e9e91a446a3f6c4edbcf7f1a5018697cb14fa`,
blob `9bab8d0e26864a64d2e8178504b79470e3a612b5`,
SHA-256 `eec8000e047e5735c3411c1f11cb90d3c79c82413a13f5de5a42abbb3c2f2e97`
(`docs/contracts/platform-service-identity-v2.md` in that repository). This is the
administrator-approved #508 pin; the repository's platform-service-identity v1 remains
unchanged. See [mandatory dispatcher verification](dispatcher-identity.md) for configuration,
cache behavior, and the execute/cancel grants. The [OCI profile](oci-profile.md) is an independent profile of the
same contract name for mode `oci`.

ADR 0006 (pool identity and the credential format) and ADR 0009 (Falcone authoritative for
revision and activation state) are Proposed. This contract follows the operator decisions
recorded in issue #124 and does not claim either ADR accepted.

## Messages and schemas

All messages are JSON objects with `version` (`"1"`) and `type`. Every object is closed
(`additionalProperties: false`) except the `params` object, which carries the action parameters.
The schemas are JSON Schema 2020-12 and reference one another by `$id`.

| Message | `type` | Schema |
| --- | --- | --- |
| Execute attempt (dispatcher to worker) | `execute` | [execute-request.v1.schema.json](execute-request.v1.schema.json) |
| Execution update (worker to dispatcher) | `update` | [update.v1.schema.json](update.v1.schema.json) |
| Cancel | `cancel` | [cancel.v1.schema.json](cancel.v1.schema.json) |
| Component status (dispatcher to worker, and back) | `component_status` | [component-status.v1.schema.json](component-status.v1.schema.json) |
| Result (worker to dispatcher) | `result` | [result.v1.schema.json](result.v1.schema.json) |
| Revision projection (inside `execute`) | none | [projection.v1.schema.json](projection.v1.schema.json) |
| Shared definitions | none | [common.v1.schema.json](common.v1.schema.json) |

Later revisions may only add optional fields or new messages; a required field is a new major
version, because INV-01 (the mapping of ctr-revision-record onto the projection) and OCI-04
consume this shape.

### Execute

| Field | Meaning |
| --- | --- |
| `activation_id`, `attempt_id` | Identifiers, 1 to 128 characters of `A-Za-z0-9._:@/-`, starting alphanumeric. |
| `attempt_number` | Integer of at least 1. Retries share `activation_id` and record separate attempts. |
| `execution_kind` | Optional `http` (default) or `job`; jobs require worker v3 profile policy. |
| `deadline` | Absolute UTC timestamp `YYYY-MM-DDTHH:MM:SS[.f]Z` (seconds 00 to 59). |
| `invocation` | `invocation_key`, optional `idempotency_key` and `correlation_id`: the invocation identity of `falcone:host/invocation-context`. `attempt-id` of that interface is `attempt_id`. |
| `credential` | The ctr-execution-credential v1 claims object, not an opaque string. Its schema is the vendored [claims schema](vendor/execution-credential.v1.claims.schema.json). Signing and transport encoding belong to that contract. |
| `admitted_revision` | Required immutable revision ID from the first durable admission, on every attempt. Must equal `projection.revision`. |
| `projection` | The pinned revision projection below. |
| `params` | The legacy `main(params)` object: `__ow_*` request fields beside the action parameters. |
| `signed_credential` | Optional string of 1 to 16384 characters: the signed form of the same `credential`, sent when the message names secrets. Used only to authenticate the [secret fetch](#workspace-secrets). `null` is malformed. A message without it is unchanged; one that names secrets without it ends `SECRET_UNAVAILABLE`. |
| `secrets` | Optional `{"version": "1", "refs": [{"name", "version"?}]}`: the [workspace secrets](#workspace-secrets) the verified revision names, 1 to 16 entries with unique names, `name` and `version` of 1 to 256 characters. References only, never values. Unknown fields, `null` and another version are malformed. A message without it is unchanged. |

The credential must be bound to the request: `credential.activation`, `credential.attempt` and
`credential.revision` equal `activation_id`, `attempt_id` and `projection.revision`. A mismatch is
malformed. The credential never reaches a guest.

### Revision projection

| Field | Meaning |
| --- | --- |
| `revision` | The pinned function revision identifier. |
| `runtime_mode` | Required. Enum `wasm` or `oci`. |
| `base` | Tagged union, or absent when the revision pins no base. |
| `artifact_digest` | Digest of the raw artifact. |
| `component_digest` | Digest of the validated component. |
| `language_profile` | `{name, version}`, an exact profile pin. |
| `engine_version`, `wasi_version`, `interface_version` | The engine (Wasmtime), WASI and host interface versions. `interface_version` is `0.2.0`, from `falcone:host@0.2.0`. |
| `imports` | Declared imports; empty means none. |
| `budgets` | Integers from 1 to 2^53 - 1: `fuel`, `memory_bytes`, `timeout_ms`, `max_host_calls`. |
| `grants` | Granted capabilities, validated as the revision-runtime-manifest grants (`@0.2.0`). |

Digests are `sha256:` followed by 64 lowercase hex digits.

`base` is one of:

- `{kind: "catalog", id, version, digest}`: a catalog base resolved to its `id@version` and digest.
  `id` is lowercase `a-z0-9._-`; `version` is a concrete `MAJOR.MINOR.PATCH`.
- `{kind: "byo", image_digest, signer_identity, attestation_ref}`: a bring-your-own image.

An unresolved default alias (`default`, `latest`, a `kind` of `alias`, any other `kind`, or any
field not listed) is malformed: Falcone resolves aliases at deploy and pins the result. Absent
means the revision pins no base; `base: null` is malformed.

The Wasm worker admits only `runtime_mode` `wasm`; `oci` is a valid projection value that the Wasm
worker refuses (below). OCI-only projection fields are added by OCI-04, additively.

### Update

`update` carries `activation_id`, `attempt_id`, a `sequence` of at least 1 and an `update` object
discriminated by `kind`:

| `kind` | Fields |
| --- | --- |
| `heartbeat` | none |
| `progress` | `completed` (integer, 0 to 2^53 - 1) and optional `total` (at least 1, at least `completed`) |
| `checkpoint` | `checkpoint_ref`: a reference to a committed checkpoint object, never its payload |

### Cancel

`cancel` carries `activation_id`, `attempt_id` and `cancel.state`: `requested` (dispatcher to
worker), `acknowledged` or `uncertain` (worker to dispatcher). `uncertain` means the outcome of the
cancellation is not known; no state claims that external side effects were reversed.

### Result

The result keeps the legacy `{status, result, logs}` envelope and adds `activation_id`,
`attempt_id`, `attempt_number` and the required `identity` block.

- `status` is `success` or `failure`.
- On `success`, `result` is the legacy handler result `{statusCode, headers?, body?}`: an integer
  `statusCode` from 100 to 599, optional string `headers`, and optional `body` (a JSON value that
  is not `null`; a 304 has none, and a 304 result carrying `body` is malformed). `class` is absent.
- On `failure`, `result` is the failure envelope below and `class` is required.
- `logs` is an array of at most 1000 strings of at most 8192 characters.

Every integer field is an integral JSON number between its minimum and 2^53 - 1 (9007199254740991); `1` and `1.0` are the same integer, and fractions and larger values are malformed.

An optional field specified as absent is never `null`: `base` in the projection, `base_digest` in
the identity, `class`, `headers`, `body`, `idempotency_key`, `correlation_id`, `total`,
`secretRef` and `guestGrantId` reject an explicit `null`. The runtime parsers read these fields
with the `present` deserializer, which distinguishes absent, `null` and a value.

#### Activation runtime identity

Every result carries `identity`: `function_revision`, `runtime_mode`, `artifact_digest`,
`base_digest` (present exactly when the revision pins a base), `wasmtime_version`,
`language_profile` and `interface_version`. `parse_result` takes the request, or the projection,
that the result answers and rejects a result whose identity does not describe it. In particular a
pinned base without `base_digest`, a `base_digest` without a pinned base, and a `base_digest` of
`null` in either case are all rejected. The base digest is `digest` of a catalog base and
`image_digest` of a BYO base. A result parsed against a request must also repeat its
`activation_id`, `attempt_id` and `attempt_number`.

## Failure codes and classes

A failure `result` is `{status, code, message, detail: {reason}, retryable}`, shaped as the
ErrorResponse of ctr-functions-api v1 without the request-correlation fields. The class is one of
`retryable`, `non_retryable` and `uncertain`; `retryable` is true exactly for class `retryable`.
A code has one class, except where the table says a reason has its own. A retried attempt of
the same activation gets the same status, reason and class. The machine-readable table is
[failure-codes.v1.json](failure-codes.v1.json), and `worker/src/api/refusal.rs` (`Code`, `Reason`),
`common.v1.schema.json` and this table must agree: `worker/tests/execute_api_local.rs` checks it.

| `code` | HTTP status | `detail.reason` | Class | Origin |
| --- | --- | --- | --- | --- |
| `GW_OCI_NOT_AUTHORIZED` | 403 | `oci_not_authorized` | non_retryable | ctr-functions-api v1 |
| `GW_BASE_DISABLED` | 409 | `base_disabled` | non_retryable | ctr-functions-api v1 |
| `GW_BASE_MISMATCH` | 409 | `base_mismatch` | non_retryable | ctr-functions-api v1 |
| `runtime_mode_not_supported` | 409 | `runtime_mode_not_wasm`, `profile_not_admitted` | non_retryable | worker only |
| `invalid_request` | 400 | `missing_path`, `non_json_body`, `malformed_http`, `malformed_message`, `budget_above_worker_ceiling`, `job_profile_not_configured`, `revision_pin_mismatch`, `workspace_mismatch` or `engine_version_mismatch` | non_retryable | worker only |
| `request_too_large` | 413 | `body_too_large` or `headers_too_large` | non_retryable | worker only |
| `execution_failed` | 500 | `max_runtime_exceeded`, `handler_failed`, `invalid_input`, `invalid_handler_result`, `guest_trapped`, `instantiation_failed`, `artifact_rejected`, `artifact_unavailable`, `memory_budget_exceeded`, `fuel_exhausted`, `host_call_budget_exceeded`, `buffer_limit_exceeded`, `uncertain_side_effects` or `internal_error` | non_retryable; `uncertain_side_effects` is uncertain | worker only |
| `timeout` | 504 | `deadline_exceeded` | retryable | worker only |
| `worker_lost` | 503 | `worker_lost` | retryable | worker or shim loss observed by dispatcher |
| `cancelled` | 499 | `cancel_requested` | uncertain | worker only |
| `busy` | 503 | `at_capacity` | retryable | worker only |
| `undeclared_import` | 422 | `import_not_declared` | non_retryable | worker only |
| `not_found` | 404 | `unknown_operation` or `unknown_execution` | non_retryable | worker only |
| `artifact_signature_invalid` | 422 | `artifact_signature_invalid` | non_retryable | worker only |
| `stale_update` | 409 | `sequence_not_newer` | non_retryable | worker only |
| `SECRET_UNAVAILABLE` | 503 | `secret_unavailable` | retryable | worker only |

The three `GW_` codes are referenced, not defined: their names, statuses and reasons are those of
the pinned error fixtures (below). ctr-functions-api v1 defines no other base error code. This
change defines every other code in the table, and no code beyond it: the budget outcomes are
`execution_failed` with a distinct `detail.reason`, not codes of their own. `GW_*` codes are
unchanged. Adding `GW_` equivalents to the functions API is a follow-up. A request this worker
refuses carries no request value in its message.

Timeouts, worker loss and capacity rejections are retryable. Validation, import rejection,
deterministic traps and payload limits are terminal (`non_retryable`). The dispatcher applies
the configured attempt limit and routes exhausted or terminal deliveries to the DLQ.
Retries may repeat side effects; they must retain activation/replay identity and use a new
attempt ID and incremented attempt number. Cancellation and explicitly uncertain side effects
retain `uncertain` and require platform reconciliation. A lost worker cannot report its own
loss: the dispatcher synthesizes `worker_lost` with the original attempt and pinned identity.
These rules apply equally to Wasm workers and OCI shims; they never authorize a runtime switch.

### The non-wasm refusal

The Wasm worker refuses any execute message whose `runtime_mode` is not `wasm` with
`runtime_mode_not_supported` (409, reason `runtime_mode_not_wasm`, non-retryable), before it checks
anything else and before anything is invoked. This includes a value the schema does not know.
`parse_projection` accepts both modes: admission, not parsing, makes the refusal.

### Legacy inputs rejected before invocation

The frozen inventory (`docs/contracts/falcone-contract-inventory.md`, legacy envelope fixtures)
requires three legacy inputs to be rejected before invocation. This contract maps them:

| Input | Code | Status | `detail.reason` | Retryable |
| --- | --- | --- | --- | --- |
| `missing-path`: `params` without `__ow_path` | `invalid_request` | 400 | `missing_path` | false |
| `non-JSON-body`: a JSON content type with an unparsable `__ow_body` | `invalid_request` | 400 | `non_json_body` | false |
| `oversized-body`: `__ow_body` longer than 1048576 bytes | `request_too_large` | 413 | `body_too_large` | false |

The checks run in this order: path, size, JSON. The size is `max-host-to-guest-bytes` of
`worker/wit/host.wit`. The content type is the `content-type` entry of `__ow_headers`, compared
case-insensitively with `application/json` ignoring parameters. The fixture labels of the inventory
(`envelope-invalid`, `body-not-json`, `body-too-large`) are not wire codes; this mapping is. The
legacy handler is not invoked for any of them.

## Transport: two pod-local listeners

Both listeners are configured in `RuntimeConfig` (`worker/src/config.rs`) and speak HTTP/1.1 with
one request per connection, `Content-Length` bodies only, and JSON responses.

| Listener | Config | Serves only | Refuses |
| --- | --- | --- | --- |
| execute | `listen_port` (default 8080) | `POST /v1/execute` and `POST /v1/components` | everything else, `404 not_found` (`unknown_operation`) |
| control | `control_port` (default 8082), a second pod-local port | `POST /v1/cancel` and `POST /v1/update` | everything else, including execute, `404 not_found` (`unknown_operation`) |

`control_port` and `artifact_path` are the two keys that runtime configuration `version = 2` adds
to the closed v1 contract (`worker-runtime-config.md`). A `version = 1` file does not accept them
(unknown keys are rejected) and serves their defaults (`8082`, `/var/run/falcone/artifacts`); a
`version = 2` file is v1 plus exactly these two optional keys, and `--check-config` prints them.
The two ports must differ.

The dispatcher uses `<pod address>:control_port` for control. Each listener has its own fixed
connection limit and its own header, body, idle and response deadlines, and nothing moves capacity
between them, so no execute traffic can consume control capacity and no connection is evicted.

| Limit | Execute listener | Control listener |
| --- | --- | --- |
| Connections | `concurrency` running executions plus 4 in admission | 16 |
| Request line and headers | 16 KiB, within 5 s | 16 KiB, within 2 s |
| Body | 8 MiB, within 30 s | 64 KiB, within 2 s |
| Longest wait for the next byte | 5 s | 1 s |
| Whole response write | 5 s | 2 s |

Every deadline is absolute from the start of its phase: a peer that drips bytes cannot extend it,
and a client that reads a large response one byte at a time is cut off when the response deadline
passes. A connection over the listener's limit is answered `503 busy` at once, with nothing read.
A header or body over its limit is refused (`413 request_too_large`, reason `headers_too_large` or
`body_too_large`); a connection that sends nothing, drips, or stalls is closed at its deadline.
Closing releases the connection thread and its permit at once.

### Admission order on the execute listener

1. A request that is neither `POST /v1/execute` nor `POST /v1/components` is `404`.
   [Component status](#component-status) leaves this order after authentication. A body longer than 8 MiB is `413`.
2. With every execution slot busy, the body is not waited for. Only bytes that already arrived
   with the headers (or are already readable without waiting) are looked at: a runtime mode other
   than `wasm` is still `409 runtime_mode_not_supported`, including when the complete body is
   already buffered, and any other request is `503 busy`.
3. Otherwise the body is read and parsed. A `runtime_mode` other than `wasm` is
   `409 runtime_mode_not_supported` and nothing is created. A projection naming an OCI image is a
   non-`wasm` runtime mode. Malformed messages are `400 invalid_request`.

### Component status

`POST /v1/components` on the execute listener says whether components are prepared, so a
dispatcher can switch to a new revision once its first call will not wait for compilation. It is
authenticated exactly like `POST /v1/execute` (the same bearer and `execute` grant; `401`
otherwise). The body, at most 64 KiB, names 1 to 16 digests; each is the raw artifact digest,
`projection.artifact_digest`, which names the files in the component directory:

    {"version": "1", "type": "component_status", "digests": ["sha256:<64 hex>"]}

The `200` answer has one entry per digest, in request order:

    {"version": "1", "type": "component_status",
     "components": [{"digest": "sha256:<64 hex>", "state": "failed", "reason": "compile_failed"}]}

| `state` | Meaning |
| --- | --- |
| `unknown` | The component directory does not hold both the component and its signature file. Also every present component when the code cache is disabled (`FS_CODE_CACHE_DISABLED`): nothing is ever prepared then. |
| `preparing` | Present, and the background scan has yet to prepare it, is compiling it or will retry it. |
| `ready` | Compiled by this worker process and its published cache entry is unchanged and has not been rejected by a load. |
| `failed` | Not prepared, with a `reason`. |

| `reason` | Meaning |
| --- | --- |
| `artifact_signature_invalid` | The signature file is unusable, or the component does not authenticate against it and the trust roots. |
| `artifact_unavailable` | The component cannot be read, for example because it exceeds 64 MiB. |
| `artifact_rejected` | The component failed validation; the same bytes never succeed. |
| `compile_failed` | The compiler failed three attempts, for a resource limit or a platform fault. A later call or a changed component may try again. |

A cache entry that is removed, truncated, rewritten or replaced, or that a load rejects, makes a
component `preparing` again until the background scan has recovered it.

A failed component returns to `preparing` when its files or its trust root change. `ready` speaks
only of the compiled code: every execution still authenticates the component, so a component
damaged after it was prepared stays `ready` and its calls are refused. Cache authority is
process-local (ADR 0013), so after a restart a component is `preparing` until it is compiled
again, even with the cache directory intact.

The request takes no execution slot, starts no compilation, waits for none and returns no path,
tenant or credential data. It does count against the execute listener's connection limit, so a
listener full of connections answers `503 busy`. A worker without this operation answers `404`,
which a dispatcher treats as "not known". A malformed body is `400 invalid_request`
(`malformed_message`).

### Cancel and update (control listener)

`POST /v1/cancel` takes a `cancel` message in state `requested`. For a running attempt it sets
the execution's cancel flag and waits up to the termination budget (500 ms) for the execution to
end, then answers `200` with the `cancel` message in state `acknowledged` (it ended) or `uncertain`
(it has not, for example because it is blocked in a host call that cannot be interrupted; RUN-02
closes that gap). An attempt that is not running is `404 not_found` (`unknown_execution`).

`POST /v1/update` takes an `update` message for a running attempt and answers `202` with the same
message. Sequences only move forward: a `sequence` that is not greater than the last accepted is
`409 stale_update`. Updates carry no payload the worker acts on in this version.

## Execution

An execute request names its artifact by `projection.artifact_digest`. The worker's platform
supplies the bytes (this version reads `<artifact_path>/<hex digest>.wasm` from a pod-local
directory; how the dispatcher delivers artifacts is recorded with INV-01) and the worker checks
the digest. Nothing a tenant supplies is ever deserialized as native code: the artifact is
validated for each invocation and independently for worker-owned preparation, compiled by
the trusted compile child, and the compiled output is loaded only
after its integrity and provenance are verified.

- **Runtime identity.** Every result carries the `identity` block of the projection and the
  pinned Wasmtime version. A projection whose `engine_version` is not the worker's pinned
  Wasmtime is refused `400 invalid_request` (`engine_version_mismatch`).
- **Handler result.** The guest returns JSON. An object with `statusCode` is the legacy
  `{statusCode, headers?, body?}` result; any other JSON value is the `body` of a 200. Anything
  else is `execution_failed` (`invalid_handler_result`).
- **Declared imports.** Every import of the component must be declared in `projection.imports`
  and be one of the worker's allowed interfaces; otherwise `422 undeclared_import` before any
  guest code runs. An empty list means no import.
- **Grants.** The capability host gets the scopes that both the projection's grants and the
  credential's `allowed_capabilities` name.

### One absolute deadline

For HTTP executions, `until` is computed once, at admission, as the shortest of the request's own `deadline`, the
projection's `budgets.timeout_ms` and the worker's `max_wall_clock_ms`. All invocation work uses that deadline:

- every supervised step (artifact fetch, verification, declared-import checking, binding the
  credential) is left at `until` or on cancel, and its result is then not used;
- the guest's epoch deadline is `until`, and no guest starts at or after `until` (checked after
  instantiation and before the handler is invoked);
- each host call's timeout is the shorter of the host-call ceiling and `until - now`, and a call
  that starts at or after `until` is refused before it reaches the host and ends the execution
  as `504 timeout`; the deadline is checked before the call is counted, so it also wins over
  `host_call_budget_exceeded`.

When `until` passes or a cancel arrives during setup, binding, validation or a cache operation, the
execution slot is released within the termination budget (500 ms) and the outcome is `504 timeout`
or `499 cancelled`, whatever the step later returns. A supervised step that was left is
abandoned: it is told to stop where it can observe that, and at
most `max(concurrency, 4)` abandoned plus in-flight supervised steps may be running. Each step
atomically reserves a unit before its thread starts; without one it is `503 busy` and its work
never runs. A unit is released before the step returns its result, or when its abandoned thread
ends, or if spawning fails. Still-running abandoned steps therefore reduce capacity for new
executions, and a refused execution holds no execution slot. A deadline or cancel always
outranks `busy` and every admission result, including the
refusal of a duplicate registration: a request for an `(activation_id, attempt_id)` that is already
running is `503 busy` before `until` and `504 timeout` once it has passed.

Compilation belongs to the worker, with one shared result per digest and one compiler
running at a time. At most `max(concurrency, 4)` digests may be pending; a new digest
when this separate queue is full is `503 busy`, while existing digests still join their result.
Calls authenticate signatures and check declared imports on every attempt.
They join pending compilation only until their own deadline or cancellation. Compilation does
not reserve a supervised-step unit or an execution slot, continues after callers leave, and
publishes its authenticated cache entry atomically. It has independent limits of 120 seconds
wall and CPU and 4 GiB address space. Compiler budget exhaustion and worker shutdown are
`execution_failed/internal_error`, rather than a caller timeout or cancellation.

A background scan prepares signed components at startup and when they arrive, without delaying
readiness. Signature verification against the trust roots precedes compilation. Failed components
are remembered rather than retried indefinitely. Shutdown sets the compiler stop flag and waits
for the compilation thread, including child kill and reap; the production compiler supervisor
bounds the child by its independent wall limit.

### Budgets

The revision's budgets are limits, not observations:

| Budget | Enforced as | Outcome when breached |
| --- | --- | --- |
| `memory_bytes` | guest memory limit: the minimum of the budget, the worker's `max_memory_bytes` and the compatibility ceiling (256 MiB); a budget above the minimum of the last two is refused before compile or instantiate | `execution_failed`, `memory_budget_exceeded` |
| `fuel` | the store's fuel; running out ends the execution | `execution_failed`, `fuel_exhausted` |
| `max_host_calls` | every guest-to-host entry counts, including storage open and drop callbacks and calls that authorization refuses; the call after the budget is refused before the host | `execution_failed`, `host_call_budget_exceeded` |
| `timeout_ms` | part of `until` | `504 timeout` |

A budget the worker cannot honour is refused `400 invalid_request` with reason
`budget_above_worker_ceiling`; it is never replaced by a default. Calls already made are not
rolled back.

## Workspace secrets

**Authentication.** Falcone signs each attempt's credential (compact JWS, EdDSA) and sends the
worker both its claims (`credential`) and, when the message names secrets, its signed form
(`signed_credential`). The worker forwards the signed form unchanged, and that token is the whole
authentication of the fetch: Falcone verifies its own signature, expiry, scope and attempt. The
request has no `Authorization` header, client certificate or worker identity, and `aud` stays as
issued. The worker does not read or verify the token. It treats it as a secret: it never reaches a
guest, a log, an error, a metric or debug output, and it is redacted like the claims.

Before it sends anything the worker also checks the claims: `aud` is `falcone-host-capabilities`,
`iat <= now < exp` and `exp - iat <= 300`, as the
[credential profile](../execution-credential/v1/README.md) requires. That only limits what leaves
the worker; it is not authentication.

A request that names `secrets` makes the worker fetch every value before the guest starts, with
the attempt's execution credential, from the one address in the worker's `secrets_endpoint`
setting (see [worker runtime configuration](../worker-runtime-config.md#workspace-secrets)).
The request follows Falcone's `host-secret-grant-api` v1:

- `POST` with a JSON body of exactly `credential` (the `signed_credential` string as received)
  and `secret_ref` (the name). No tenant, workspace, version or other field is sent.
- The address is `https`, or `http` to a `*.svc` or `*.svc.cluster.local` host.
- Success is `200` with exactly `value` and `version`. A reference that pins a `version` is
  satisfied only by that version.
- One request per name, at most 4 at once, 2 seconds each and 5 seconds for all, never beyond
  the execution's deadline. A redirect is not followed and a body over 64 KiB is refused.
- The request is the worker's own: it does not use the guest's HTTPS path or its host list.

Any other answer, a value shorter than 8 characters, values too large to redact, a request
without `signed_credential`, or a worker without the setting ends the execution as `503 SECRET_UNAVAILABLE` before guest code runs. The
message never says which name or why. A deadline or cancel outranks it.

The guest reads a value with `falcone:host/secrets@0.2.0` `get(name)`, which answers only for
the names of this request and is otherwise `denied`. Each call counts against `max_host_calls`.
The component must declare the import in `projection.imports` like any other.

Values live in memory for one attempt: they are fetched again by the next call, so a changed
secret needs no new build, and they are never written to disk, the component cache, settings,
metrics or debug output. Buffers the worker owns are zeroed when the attempt ends; copies made
by the TLS library, the engine and the guest's linear memory are released with them but cannot
all be overwritten. A worker with the setting makes its process not
dumpable before it listens, which also stops dumps to a `core_pattern` collector, sets its core
file limit to zero, and does not start if it cannot.

Every fetched value, its base64 forms and its URL-encoded form are redacted from the result,
logs and error texts with the marker `[REDACTED]`, under the matching rule below (each line of
a multi-line value also counts as a secret). A result that still holds a value after its strings
are redacted is replaced by the string `[REDACTED]`. Redaction matches these forms only: a
function that transforms a value in another way (reverses, encrypts or splits it) is not caught.
A function reads its own workspace's secrets, and what it does with them is its own.

## The execution credential and logs

The credential is bound in the host binding layer (`worker/src/server/platform.rs`) and nowhere
else. The guest receives no environment, no preopened file and no memory export holding it, and
the worker never formats it. Log lines that reach a result are redacted on every exit path:

- the secrets are the claim strings of the credential (`iss`, `aud`, `tenant`, `workspace`,
  `pool_profile`, `revision`, `activation`, `attempt` and every scope and secret name of its
  grants);
- no output line contains eight or more consecutive characters of a secret, or a whole secret
  shorter than eight characters;
- text is redacted in full and only then cut to 8192 characters, so a secret that is longer than
  the cut, crosses it, or ends exactly at it is gone before the cut; each replaced run is the
  marker `<redacted>`;
- redaction is bounded: the matcher holds at most 2^20 secret windows and one execution scans at
  most 4 Mi characters. Building the matcher is bounded while it runs, not after: the cap on
  windows is checked as each window is inserted, a build examines at most 4 Mi windows
  (duplicates included), and it ends at the execution's absolute deadline `until`. Past any bound
  the execution fails closed: every log line is dropped and `logs` is the single line
  `<redacted>`.

## Test-only hooks

Delay and stall hooks, validation counters and their accessors exist only under `cfg(test)` or the
`qualification-hooks` feature of the worker crate and are absent from release builds.

## Grant versions

The credential's `allowed_capabilities` keeps the canonical capability-grants v1 reference (`falcone:host/*@0.1.0`), while the request's `projection.grants` validate against the revision-runtime-manifest grant definitions at `@0.2.0`; bumping capability-grants to 0.2.0 is a follow-up in Falcone and this contract changes nothing there.

The two lists are validated separately and never mixed: a credential with a `0.2.0` grant fails, and
a projection with a `0.1.0` grant fails. The credential's `$ref`
(`https://falcone.dev/contracts/serverless/capability-grants/v1#/$defs/grant`) is kept exactly as
published and is resolved offline from [vendor/](vendor/README.md).

## Runtime parsers and redaction

`worker/src/api` has typed serde structs and the entry points `parse_request`, `parse_projection`,
`parse_update`, `parse_cancel` and `parse_result(result, request_or_projection)`. They enforce the
schemas with serde and explicit checks and never load or evaluate JSON Schema (`jsonschema` is a
dev-dependency). Every rule is compiled in every build.

Redaction by construction: no type in `worker/src/api` derives `Debug`. Each type that can hold a
request value implements `Debug` and `Display` by hand and prints `<redacted>` for it; plain enums
print only variant names. Parse errors name the violated rule and never quote the input. The
serialized refusal keeps the contract fields above; only formatted error text is redacted.

## Conformance

`worker/tests/execution_api_contract.rs` runs under `cargo test --workspace --locked` and executes
no guest code and no network access:

- every fixture under `worker/tests/fixtures/contract/` is validated with the `jsonschema` crate
  against the complete schemas, with the vendored schemas registered offline, and the runtime
  parser must agree: a fixture the schema rejects is rejected by the matching `parse_*` function,
  and one it accepts is accepted. `result/cross/`, `request/rejected/` and `update/rejected/` hold
  documents that a schema alone cannot judge (cross-document or cross-field rules); the schema
  accepts them and the parser rejects them;
- the vendored schemas and the pinned functions-api error fixtures have their sha256 values pinned;
- the failure code table is compared with the pinned functions-api error fixtures: every worker
  code of origin `functions-api` appears there with the same status, reason and retryability, and
  the worker-only codes are exactly the three above;
- the legacy fixtures of the inventory are used byte for byte, with sha256 values equal to the
  inventory, and valid ones round-trip through the worker types unchanged.

## Service conformance

`worker/tests/execute_api_local.rs` runs a real server on loopback sockets, with guests compiled
from WAT and a test platform at the system boundary. It covers identity, the refusals and their
admission order, declared imports, credential absence and redaction (including the cut point and
the over-budget marker), saturation with stalled connections on both listeners, the listener
refusal matrix, timeout selection, every budget, supervised validation and cache stalls under
`until` and cancel (measured against the 500 ms termination budget), HTTP ceilings, transfer and
response deadlines with slot recovery, the production binary and image layout, and that this
document, `failure-codes.v1.json`, `common.v1.schema.json` and `refusal.rs` agree on every code.
Tests synchronize on server-side events (guest start, setup and cache stages, slot release), never
on fixed sleeps, and each starts its own server so no capacity or state is shared.

`worker/tests/cluster_execute_api.rs` runs the same suite unchanged in a Pod Security restricted
pod (seccomp RuntimeDefault, read-only root filesystem, arbitrary non-root UID) in an
`fs-test-run01-*` namespace, gated by `FS_TEST_CLUSTER` (skipped with an explicit message when
unset), and records one evidence line per case beside the saturation cases.

## Provenance

All sources are in gntik-ai/falcone, public. The maker sandbox cannot read that repository, so the
pinned excerpts were supplied by the operator (issue #124, 2026-11-08 and 2026-11-11).

| Source | Revision | sha256 | Use |
| --- | --- | --- | --- |
| docs/contracts/serverless/functions-api/openapi.v1.yaml | a19f40ab9e160cd522c110efd50c30b2f5e0d708 | 03121286b0c7ec716304d51a41b866477f4fc21671d95ebeafb8bf9da70e8960 | ctr-functions-api v1: error envelope, provisioning failure reasons |
| tests/contracts/functions-api/fixtures/errors/base_disabled.json | a19f40ab9e160cd522c110efd50c30b2f5e0d708 | 9ed46a38dca56af8f9b9fdc16a413fec45f48a4b1324de2d9a400ed31c49c7d8 | pinned copy in `worker/tests/fixtures/contract/functions-api/errors/` |
| tests/contracts/functions-api/fixtures/errors/base_mismatch.json | a19f40ab9e160cd522c110efd50c30b2f5e0d708 | 2ac0fa4c05c628d6a251657de9918564652d32af9473502de510eaedfdcfa92c | same |
| tests/contracts/functions-api/fixtures/errors/oci_not_authorized.json | a19f40ab9e160cd522c110efd50c30b2f5e0d708 | ef0763c3f590a7e5fb31b59073e240d5320681b0f70f13757327cdb7bb26d740 | same |
| docs/contracts/serverless/execution-credential/execution-credential.v1.claims.schema.json | a19f40ab9e160cd522c110efd50c30b2f5e0d708 | 9c98ba16548e724004fbf17c38d3d689fd7183d25b386c83e61b13ff8b31ecf0 | vendored claims schema (ctr-execution-credential v1) |
| docs/contracts/serverless/capability-grants/capability-grants.v1.schema.json | a19f40ab | 7f93939d0cc4b87d0bb6ef9af145a8b68a060ab918dc96ffc6247086a2b25dd2 | vendored grant definitions the claims reference |

The legacy envelope and invocation-identity fixtures are those of
`docs/contracts/falcone-contract-inventory.md` (MIG-01.t3, #278); their sources and hashes are
recorded there. This task does not edit the inventory.

### Functions API v1 backend projection

[functions-api-mapping.v1.json](functions-api-mapping.v1.json) freezes the HTTP
status and ErrorResponse core for every published code/reason pair, including
sandbox rejection, deadline expiry and unavailable artifacts/capacity. The
`api::functions_v1::failure` projection accepts either backend's failure core,
validates the code/reason/status/retryability combination and returns canonical
contract text. Unknown codes or reasons are errors, never generic 500 fallbacks.
The public Falcone facade supplies requestId, correlationId, timestamp and resource;
execution identity and logs remain in the execution result, outside ErrorResponse.

`cargo test --locked -p falcone-serverless-worker --test functions_api_mapping`
checks the table exhaustively against the worker's typed outcomes and an OCI
conformance stub, compares the three pinned Functions API error baselines, and
replays the inventory's eight valid handler envelopes unchanged. This is outcome
protocol conformance, not OCI runtime or cluster qualification. Functions API v1
publishes only base_disabled and base_mismatch; additional base errors require a
versioned Falcone contract before they can be mapped here.

[functions.invoke conformance](functions-invoke.md) additionally pins the legacy
activity envelope and delivery class for every outcome in both runtime modes.
The table is checked by the workspace test suite.

### Job lifetime (JOB-01)

`execution_kind` is optional (`http` by default); `job` identifies an asynchronous
job dispatched by Falcone. A job requires a configured exact `name@version`
language profile. Missing policy is `400 invalid_request` with
`job_profile_not_configured`. Its lifetime starts at admission and includes
artifact loading, compilation, setup and execution. Only the profile's Wasm
`max_runtime` bounds that lifetime; HTTP request deadlines, projection
`timeout_ms` and interactive worker wall-clock ceilings do not shorten it.
Connection closure and response-write deadlines do not cancel an accepted job.
The existing cancel endpoint still cancels it explicitly.

At its limit the job is interrupted and reports `500 execution_failed`, reason
`max_runtime_exceeded`, class `non_retryable`, `retryable: false`. This is a
terminal outcome even when a host mutation's side effects are uncertain; it
must never be classified as retryable `timeout`. Falcone owns durable outcome
storage and delivery after disconnection. Its dispatcher must supply
`execution_kind: job` and consume this terminal reason (gntik-ai/falcone).


### Durable Activity revision pin

Every execute request requires `admitted_revision`: the immutable revision ID
recorded by Falcone at the invocation's first durable admission. Falcone must
load this value from the accepted invocation on every dispatch, including retries
and dispatch after worker restart; it must not resolve the current default again.
The projection and credential still describe the requested revision. A projection
that differs from `admitted_revision` is refused before artifact fetch, binding
or execution with HTTP 400, code `invalid_request`, reason
`revision_pin_mismatch`, class `non_retryable`. Missing, null and empty pins
are malformed. The worker never substitutes another revision.

The worker is stateless with respect to durable invocations. Persisting and
authenticating the admission record, retaining its artifact, and choosing the
default at first admission belong to `gntik-ai/falcone`; this field comes from
the trusted dispatcher, never from guest parameters. The production API regression
suite publishes a newer revision between attempts and verifies the original
projection still executes and an attempted pin change is refused. The same suite
runs in the restricted cluster qualification pod; it does not deploy Falcone
function metadata or exercise its external Activity implementation.

## Function artifact authentication

Before validation, compilation, native cache loading or instantiation, every admitted
attempt verifies detached Ed25519 build provenance, including on a cache hit. The local
platform reads `<artifact_path>/<hex digest>.signature.json`, bounded to 16 KiB.
Missing, malformed, oversized, unsigned, tampered or untrusted evidence produces
`422 artifact_signature_invalid`, non-retryable, and one structured
`artifact_signature_rejected.v1` audit event containing only revision, artifact digest
and the fixed failure code. Signature bytes, build inputs and credentials are never
included in that event. Execution cancellation and deadline precedence are unchanged.

The closed JSON evidence object has `key_id`, `provenance` and `signature` (an array
of the 64 Ed25519 signature octets). `provenance` is a closed object in this field order:
`version` (integer 1), `revision`, `artifact_digest`, `source_digest`, `builder`.
The signature covers the bytes `falcone.function-artifact.v1` followed by a NUL and
compact UTF-8 JSON serialization of that typed provenance object, in the stated field
order. The digests use lowercase `sha256:<64 hex digits>`. Both the requested revision
and digest must match; the actual component bytes must hash to that digest. The
source digest identifies immutable build inputs. The trusted signing builder attests
this provenance; the worker does not fetch or execute source inputs.

`artifact_trust_roots_path` configures an operator-owned directory (default
`/etc/falcone/artifact-trust-roots`), separate from tenant artifact storage. Each
`<key_id>.json` is a closed object with `public_key` (32 public Ed25519 verification
octets) and `builder` (the authorized builder identity). Key IDs contain 1–128 ASCII
letters, digits, hyphens or underscores; paths and algorithms are never selected by
the artifact. No private signing material belongs on the worker. Roots are read on
each attempt to support rotation and revocation without trusting warm cache entries.
Missing roots fail closed. Operators must mount roots read-only from trusted platform
configuration, outside any tenant-writable directory.

Falcone integration finding: its artifact publisher must supply this detached signed
provenance alongside the raw component. The existing source-build contract exposes
attestation/signature references but the worker's local artifact adapter previously
received only component bytes. Falcone owns resolving those references through its
storage binding; falcone-charts owns mounting the public trust directory and configuring
its path. No unsigned compatibility fallback is provided.

This security-sensitive change requires a second reviewer and explicit operator approval
under Hermes R3 before rollout.

### Interactive profile admission and probe listener (#513)

The optional version 2/3 runtime setting `interactive_profiles` lists exact
`name@version` identifiers. An interactive projection outside the list fails
before artifact loading, compilation or instantiation with the existing result
envelope: HTTP 409 `runtime_mode_not_supported`, reason `profile_not_admitted`,
non-retryable. Its canonical message and Functions API mapping retain the
existing code's values. Absent means existing behavior; empty denies all
interactive requests. Jobs use `job_profiles` independently.

`serve` also binds `probe_port`: GET `startup_probe_path` (default `/startupz`)
and `readiness_probe_path` (default `/readyz`) check fresh service-identity JWKS
reachability and local artifact-directory accessibility. GET `/livez` is fixed
and independent of those checks. See [runtime configuration](../worker-runtime-config.md#interactive-admission-and-probes-513)
for the precise definitions and #506's configuration keys. Probe paths need no
token and are unavailable on execute/control; execution operations are unavailable
on the probe listener. Draining is outside this change.

Contract files changed by #513: `worker-runtime-config.md`, this document,
`common.v1.schema.json`, `failure-codes.v1.json`, and
`functions-api-mapping.v1.json`, and `functions-invoke.v1.json`, plus the worker result fixture
`failure-profile-not-admitted.json`. No pinned Falcone source is changed.
Falcone pins a copy of this contract and maps worker failures generically rather
than by reason; a later refresh of that copy is needed and accepted for alpha.
R3 requires a second review and administrator approval before merge. This change
performs no deployment or image release.
