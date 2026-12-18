# Workflow start/status contract import

Consumers #2163 and #2164 use `provenance.json`, `inventory.json` and the
`upstream/` tree beside this file. The active owner version is `v1-alpha2`, with
transport version `v1`; DSL `v1.0` and published definition versions are separate.
The exact owner revision is
`c39d35c6a5798e999d44ee5cda4dff96b7a028f5`, merged by
[falcone-workflow #432](https://github.com/gntik-ai/falcone-workflow/pull/432).
The predecessor merged in
[falcone-workflow #427](https://github.com/gntik-ai/falcone-workflow/pull/427)
at `eda1899c08beddf5f8f83130e325520f40dc993e`. The owner authorization and
expanded unavailable/identity scope are recorded in
[falcone-workflow #431](https://github.com/gntik-ai/falcone-workflow/issues/431).
Owner descriptions retain their original draft wording unchanged.

Every imported file retains its original repository-relative path under
`upstream/`. `provenance.json` records its SHA256 and verified Git blob ID at the
merged revision. This includes both owner manifests, both offline validators,
the historical handler snapshot and OpenAPI evidence. The predecessor manifest's
`packages/engine/src/runs/index.ts` digest refers to the saved historical bytes at
`packages/engine-api/test/fixtures/engine-run-v1/runs-index.ts.txt`; it does not
pin the current handler. No imported source is executed by product code.

## Inventory and evidence

`inventory.json` lists every native start/status case, including full bodies,
identifiers, statuses and schema names. It reproduces the complete source-derived
CON-01 start, get and duplicate-start records, including every status, shape,
identifier rule and citation. Their evidence is Falcone repository source at
`47674add95223e6ccd7f6f0dcd11106469a0a30e`, preserved by the owner at the merged
revision above. These are source-derived fixtures, not staging captures.
The inventory explicitly excludes cancel, child cancellation, list, retry and
signal from this start/status subset.

The imported `runs/alpha2/get-unavailable.json` is explicitly a
`NEW ALPHA FACADE RESPONSE`, authorized by #431. Legacy `get.json` lists 503 and
the generic error shape without an example body. The imported
`con-02-additions/backend-unavailable.json` is cancellation evidence only;
it must never stand in for GET or POST evidence. No legacy unavailable body or
fresh upstream observation has been invented. Native POST and GET unavailable
examples are present in the alpha2 fixtures. The owner defines the new public
GET body; public POST error translation remains an adapter integration task.

## Public facade and native mapping

The normative mapping is the unchanged owner `engine-run-v1/README.md`, with
identity and GET-unavailable superseded by `engine-run-v1-alpha2/README.md` and
`identity.json`. The following table indexes those rules for consumers.

| Concern | Public facade | Native contract and integration obligation |
| --- | --- | --- |
| Start | POST `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions` | POST `/runs`; required `flowRef`, `definitionVersion`, `compiledPlanHash`, `idempotencyKey`; no arbitrary input field |
| Status | GET the execution route with `/{executionId}` | GET `/runs/{runId}` against the recorded backend |
| Scope | Authenticate user, membership, flow ownership and start/read permission | Bind verified tenant/workspace, actor and flow/version/hash; out-of-scope GET is indistinguishable 404 |
| Identity | Facade signs after authorization | Sole carrier is Authorization Bearer compact JWS; Ed25519/EdDSA, configured issuer/audience/caller/key, required scope and actor, lifetime at most 60 seconds, skew at most 5 seconds; invalid assertions return 401 before SQL |
| Identifiers | `executionId` equals structural legacy `workflowId`; legacy `runId` is a Temporal attempt | Native `runId` is an opaque engine UUID; persist public IDs, backend, native ID, scope, flow and version together |
| Acceptance | Public start status Running and numeric published version | 201 only after durable transactional acceptance; 200 same-request replay; acceptance is separate from execution |
| Status mapping | Running, Completed, Failed, Cancelled, Terminated | pending/running/waiting → Running; terminal succeeded → Completed, failed → Failed, cancelled → Cancelled, terminated → Terminated; terminal outcome takes precedence |
| Terminal payloads | Legacy input/result are null; GET version is string or null | Success requires output; failure requires error, possibly null; apply existing redaction and bounds before exposure; do not fabricate timestamps/events |
| Idempotency | Unkeyed starts create fresh IDs; deterministic trigger duplicates do not compare input; HTTP key rules remain distinct | Namespace tenant/workspace/flow/key; compare validated full JSON request; omission differs from empty object; replay precedes plan lookup; differing request returns 409 |
| Rejection | Translate native reasons into public code/message envelopes | 422 unknown_plan or unsupported_version; scoped 404 not_found; no run committed on rejection |
| POST unavailable | Preserve operation key and request for reconciliation | 503 commit_not_performed only for proven non-commit; ambiguous acceptance must never be labelled non-commit |
| GET unavailable | New alpha 503 WORKFLOW_BACKEND_UNAVAILABLE body is pinned | 503 read_unavailable; bounded exponential backoff and jitter; preserve backend and authorization; no conclusion about POST commit or run existence; never create a replacement run |

Administrator staging identity configuration, runtime signature enforcement,
actor audit binding, durable public/native mapping, publication/hash checks,
payload redaction, quota/admission and transport error translation remain
integration gates. The owner records that handlers do not emit these 503 responses
and do not implement cryptographic HTTP authentication. Importing examples proves
neither working endpoints nor staging qualification. No unsigned identity mode,
retry policy beyond the owner contract, or replacement-run behavior is added.

## Offline validation and delivery

`pnpm test:contracts` discovers
`tests/contracts/workflow-engine-run-import.contract.test.mjs`. It verifies the
complete import and inventory against immutable digests and runs both unchanged
owner validators. Those compile every schema definition offline, validate wire
examples and exercise malformed requests, wrong versions, missing references,
dropped cases, unavailable semantics and synthetic identity refusals. Additional
import controls reject changed bytes, missing files and unlisted files.
The unit discovery regression deliberately fails this suite and also removes it,
proving root discovery cannot silently drop the contract gate.

After reviewed delivery, record the resulting Falcone merge commit and actual
test output in delivery evidence; that future commit is not known at import time.
Consumers must use these named pins in #2163 before #2164 and cohort routing.
Runtime adapter consumption and staging proof require subsequent verification.
Before adoption, revert unused artifacts through review; after adoption retain
immutable pins and fix forward. No run data changes are involved.
