These fixtures record repository behavior at Falcone commit
`47674add95223e6ccd7f6f0dcd11106469a0a30e`; they are not deployed observations.
The predecessor schema calls source-derived provenance `evidence.kind: repository`.
Classification strings use that schema unchanged. `preserved` records the legacy
behavior to retain as a parity baseline; it does not introduce new semantics.

Source inspection used the connected GitHub file reader at the pinned ref:

- `apps/control-plane-executor/src/runtime/flow-executor.mjs`
  (blob `48388edaef8fcd549f39c37c2177a1bb7082bbfb`)
- `apps/workflow-worker/src/workflows/DslInterpreterWorkflow.ts`
  (blob `5e39e80fda0985f5e49ae2f435fd021861d0c244`)
- `apps/control-plane-executor/src/runtime/server.mjs`
- `packages/internal-contracts/src/http-idempotency.mjs`

The executor does not define HTTP methods, routes, success statuses or serialized
error envelopes. Supplemental server citations establish those fields. Error
status arrays cover executor/provider failures; shared transport authentication,
workspace routing, request parsing and optional keyed HTTP middleware are
explicitly outside those arrays. No requests were made to a cluster.

Response schemas use descriptive field/type arrays so the shared redaction guard
does not mistake schema field names for captured identity values. They are source
shape descriptions, not an executable JSON Schema.

Identifier patterns describe structural workflow IDs, not UUID validation.
Manual start/retry generate UUID suffixes; deterministic trigger overrides need
not be UUIDs. Existing-run parsing also accepts schedule IDs. `runId` is the
separate Temporal attempt identifier, not the public `executionId`.

The duplicate-start fixture distinguishes internal deterministic trigger IDs
(no input comparison) from HTTP Idempotency-Key replay (request fingerprint
comparison). Unkeyed public starts always generate fresh IDs. The child fixture
records cancellation propagation through the cancellable scope; it makes no
claim about deployed timing or a newly configured parent-close policy.

Upstream finding for gntik-ai/falcone: `flow-executor.mjs:1123-1135` says retry
recovers the original input, but never reads it and omits state from startInputFor.
The retry fixture records this discrepancy; no workaround is implemented here.

`src/matrix/runs.ts` loads this slice through the existing matrix validator.
The published loader remains unchanged; publication belongs to a later task.
