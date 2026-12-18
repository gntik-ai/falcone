# ctr-engine-run-api v1 — alpha, offline integration contract

Import `schema.json` (JSON Schema draft-07, definitions named StartRunRequest,
RunReceipt, RunView, StartRejection, IdempotencyConflict, RetryableUnavailable,
RunNotFound), `fixtures.json` (exact JSON requests/responses), and `manifest.json`
(SHA256 of raw bytes, repository-relative paths). No network schema resolution.
This directory is the immutable alpha pin; later changes require a new pin.
The manifest records the implementation source commit, not a claim that these
new artifacts already exist at that commit. Record the eventual merge commit
alongside these hashes in the consumer import review.

## Transport and trust boundary

Exact internal paths, without a prefix: POST `/runs`, GET `/runs/{runId}`.
Bodies and responses use application/json. Select contract v1 in the deployment's
adapter configuration, not a caller body field. No query parameters are supported.
All other operations (list, cancel, retry, signal, schedules, history and approvals)
are unsupported by this alpha contract. No full parity or working HTTP endpoints
are claimed. Fixtures are contract oracles, not deployed observations.

Existing identity policy: docs/architecture.md, public facade boundary table and
execution sequence step 1; docs/design.md and ADR 0001 preserve Falcone's facade.
The facade authenticates the user, verifies tenant/workspace membership, flow
ownership and start/read permissions. The engine must authenticate the calling
facade service and accept verified tenantId, workspaceId and actor subject only
from its authenticated, integrity-protected context. A body, query or arbitrary
forwarded header cannot establish identity. Never persist raw tokens or secrets.
Missing/invalid authentication or scope must fail before database access, with no
fallback identity. Choice of service authentication, claim issuer/audience and
wire context carrier is an administrator-approved integration gate: this artifact
does not invent a new identity policy or insecure header convention.

Trusted context is separate from the strict untrusted StartRunRequest schema.
The engine must independently bind plan lookup to verified tenant/workspace,
flowRef, compiledPlanHash and definitionVersion. Facade read authorization must
also bind the public flow to the recorded run: knowledge of a run ID is insufficient.
Absent and out-of-scope reads both return 404 {"reason":"not_found"}.

## Acceptance and versions

Required start fields are flowRef (opaque flow identifier), definitionVersion
(opaque immutable published version string), compiledPlanHash (sha256-prefixed
lowercase digest), idempotencyKey (nonempty string). Labels and typed attributes
are optional; no arbitrary workflow input field is supported yet. A plan must be
published and persisted before start, never supplied by a tenant in the request.
DSL `v1.0` describes workflow language semantics; contract `v1` describes this
transport. Neither is definitionVersion. Stored interpreter_version and plan_hash
pin execution semantics independently; changing the deployed interpreter must not
reinterpret existing runs.

The idempotency namespace is (tenantId, workspaceId, flowRef, idempotencyKey).
Compare the full schema-validated request as JSON values (object key order is
irrelevant; omission differs from an empty object). An identical retry returns
200 and the original receipt, including after execution terminates. A different
request in that namespace returns 409. Replay precedes plan lookup. First start
returns 201 only after one PostgreSQL transaction commits run, pinned plan
reference, first ready work, audit event and idempotency record. A lost response
is retried with the identical key/body. Unknown or differently scoped plan is
422 unknown_plan; a mismatched definition version or unsupported alpha graph is
422 unsupported_version. No run is committed on rejection. A known non-commit
may return 503 commit_not_performed; an ambiguous commit must be reconciled via
the same key, never described as known non-commit.

GET returns 200 RunView. Acceptance is distinct from execution. Nonterminal
pending/running/waiting views have terminalOutcome none. Terminal views have
succeeded/failed/cancelled/terminated; succeeded carries output, failed carries
error, both JSON values and possibly null. Other outcomes omit output/error.
Output/error must obey Falcone redaction and bounded payload policy before HTTP
exposure; arbitrary persisted connector error objects are not automatically safe.

## CON-01 mapping and integration gaps

Legacy evidence is packages/contract-fixtures/fixtures/runs/{start,get,duplicate-start}.json
at Falcone commit 47674add95223e6ccd7f6f0dcd11106469a0a30e, with source paths and
line citations in those fixtures. Their hashes are included here. Review those
citations independently against the legacy source before consumer adoption;
this offline change does not claim a fresh independent upstream source review.

Legacy start executionId equals workflowId (tenant:workspace:flow:suffix); legacy
runId is a Temporal attempt ID. Native runId is an opaque engine UUID, never a
Temporal ID. The facade must durably map public executionId/workflowId to backend,
native runId, tenant/workspace, flow and published version. It must not parse a
native UUID as a legacy workflow ID. Start maps receipt acceptance to legacy
Running, retaining the facade's published numeric version. GET maps pending/running
to Running, waiting to Running, succeeded to Completed, failed to Failed,
cancelled to Cancelled and terminated to Terminated. Terminal state takes precedence.
Legacy GET version is string|null and input/result are null; native output/error
are an explicit new source of terminal data, not evidence that legacy returned it.
Legacy timestamps/events cannot be fabricated from this native view. Public error
code/message envelopes require facade translation, not passthrough of reason.
Legacy unkeyed starts generate new IDs; the facade must generate and retain an
operation key for native retries. Legacy deterministic-trigger duplicate behavior
is not equivalent to native full-request idempotency.

Integration follow-up (no runtime enablement in this change):

- Engine handlers packages/engine/src/runs/index.ts implement scoped SQL acceptance
  and replay but take only VerifiedScope tenantId/workspaceId: verified actor and
  durable actor audit lineage are missing. Add authenticated HTTP/context adapter
  and schema validation; plain TypeScript types do not authenticate callers.
- Existing openapi/runs.yaml omits handler output/error. This pinned schema includes
  them; synchronize runtime transport/types during integration and enforce terminal
  consistency and safe output/error serialization.
- Plan seed tests are not a production publication/hash-verification pipeline.
  Verify canonical plan digest, publication ownership and interpreter compatibility.
- Flow ownership on GET and durable public/native mapping are missing; getRun only
  scopes tenant/workspace. gntik-ai/falcone owns public mapping, routing, admission,
  quota reservation, version conversion, error mapping and missing legacy fields.
  These are findings for its integration issue #2163, not local workarounds.
- Existing workspace label/attribute limits and 422 attributes_limit_exceeded remain
  defined in openapi/runs.yaml; the SQL start handler does not enforce them yet.

Authenticated facade, verified scope, durable acceptance, plan identity and
idempotency are mandatory integration gates, never permitted stubs. Second security
review and explicit administrator approval (Hermes R3) precede deployment; unresolved
identity choices remain blocked at that gate. Merge through normal review, then
record merged paths, commit, manifest hashes and test output in the Falcone import
draft. Staging/security qualification is separate. Revert unused artifacts through
review; after adoption retain pins and fix forward. Never delete plans or run data.
