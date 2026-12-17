# functions.invoke conformance v1

`functions-invoke.v1.json` pins the legacy `{status, result, logs}` envelope,
HTTP transport status and delivery class for every declared worker code/reason.
`worker/tests/functions_invoke.rs` checks completeness against `Code::ALL` and
its reasons under the existing workspace test command. Handler HTTP errors are
successful executions, not activity failures. Null, scalar and structured handler
values and the eight frozen legacy-envelope fixtures retain their result shape.

The Wasm path uses the worker's result constructors. The OCI conformance stub
round-trips the same complete result protocol with an OCI runtime identity and
validates it against an OCI projection. This does not execute an OCI workload or
authorize OCI on the Wasm worker.

Missing operations/executions, runtime failures, OCI authorization and disabled
bases are terminal. Deadline timeouts, worker loss and capacity refusals are
retryable. A job's `max_runtime_exceeded` is terminal, distinct from a deadline.
Cancellation and uncertain side effects retain the existing `uncertain` class
and `retryable: false`; consumers must reconcile them rather than retry blindly.

The Temporal activity implementation lives in `gntik-ai/falcone`. This repository
contains frozen legacy handler fixtures and the worker boundary conformance
corpus, not that repository's activity test runner. The platform should consume
this corpus to verify its own activity mapping; worker tests make no claim to
execute the external activity implementation.


Every Activity dispatch must include `admitted_revision` from the first durable
admission, with the original projection and a fresh attempt-bound credential.
The worker refuses a different projection with non-retryable `invalid_request`
and reason `revision_pin_mismatch`. Falcone must persist and reload this pin;
resolving the current default on retry does not meet this contract.

For `functions.invoke`, the trusted dispatcher supplies `activity` with
`workflow_id`, `run_id` and `activity_id` from Temporal's Activity context. These
values and `invocation.invocation_key` remain unchanged across Activity retries;
`attempt_id` and its credential binding are fresh per attempt. The worker copies
`activity` into each `wasm_attempt_usage.v1` record alongside the logical key,
attempt ID, retry ordinal and pinned revision. `activity` is optional for other
callers of the execution API and is never read from guest parameters. Persisting
the logical key and supplying Temporal metadata are responsibilities of
`gntik-ai/falcone`.

Workspace scope comes exclusively from the execution credential claims supplied
by the authenticated dispatcher under the execution-credential contract. Optional
`workspace` assertions at the execute-message level or in `params` must equal the
credential workspace; a mismatch (including a non-string task value) returns
non-retryable `invalid_request` / `workspace_mismatch` before artifact access or
binding. The server calls `Platform::rejected` when execute-message parsing or protocol admission is rejected. Its default
structured `execution_rejected.v1` audit event contains only the refusal, never
input values or credential claims. Operators may route this hook to their audit
sink. This does not add credential signature verification to the claims-object
worker protocol; signing and authenticated transport remain governed by the
execution-credential contract.
