# Falcone internal synchronous dispatch envelope v1

This is a Falcone-authored internal contract for #2162. It is not an upstream
worker dispatch-message schema. The upstream execute schema represents the required
revision, runtime mode and verified execution scope using its existing fields.
The standalone revision record remains in `../revision-record/`.

## Provenance and offline validation

`../../worker-execution-api.manifest.json` pins ctr-worker-execution-api v1 from
[gntik-ai/falcone-serverless #124](https://github.com/gntik-ai/falcone-serverless/pull/124),
commit `9a103abbd1e2e6b7a3ec627df0df2b292206c218`. Every imported source path,
local path, schema ID, Git blob hash and SHA256 is recorded. Import verification
compared the received bytes with the source Git blob hashes. The entire upstream
worker contract directory is unchanged (two upstream Markdown files are exempt
from local Markdown lint because their blank lines must remain byte-exact); its revision-runtime-manifest dependency
is separately copied under `../../worker-execution-api-dependencies/`.

`pnpm test:contracts` discovers `tests/contracts/worker-dispatch.contract.test.mjs`.
It registers all pinned schemas locally, compiles every schema and resolves every
reference without network access. Mapping checks supplement JSON Schema with
cross-field equality constraints. Fixtures contain synthetic claims, no signed
credential or token. Schema validity does not establish authentication: #2162 must
supply claims already verified by its credential verifier and a projection from
the verified pinned revision artifact. The production source is
`createRevisionRuntimeReader(db)` in `apps/control-plane/revision-runtime-manifest.mjs`;
its scoped read returns the manifest and worker projection for an already pinned
revision. See `apps/control-plane/functions-api/revisions/README.md` for the write
boundary used by #2167 and consumption by #2162.

## Exact mapping consumed by #2162

The transmitted body is a deep copy of `execute`, with no additional worker fields.
All equality checks below are required before dispatch; strings survive exactly,
without normalization, re-resolution of a current revision, or replacement of scope.

| Internal field | Upstream execute field | Rule |
| --- | --- | --- |
| `version` | none | Local envelope version `"1"` |
| `revision.revision_id` | `admitted_revision`, `projection.revision`, `credential.revision` | All equal |
| `revision.runtime_mode` | `projection.runtime_mode` | Equal; synchronous alpha fixture uses `wasm` |
| `revision.tenant_id` | `credential.tenant` | Equal |
| `revision.workspace_id` | `credential.workspace`, `workspace` | All equal; workspace required by this mapping |
| `revision.function_id` | none | Local lookup/audit association only; worker v1 has no function ID field |
| `verified_projection` | `projection` | Entire verified runtime identity copied exactly, including artifact/component digests |
| `verified_identity` | `credential` | Entire verified claims object copied exactly, including issuer, audience, pool profile, times and allowed capabilities |
| `verified_identity.activation` | `activation_id` | Equal |
| `verified_identity.attempt` | `attempt_id` | Equal |
| `execute.version`, `execute.type` | `version`, `type` | Upstream constants `"1"`, `"execute"` |
| `execute.activation_id`, `execute.attempt_id`, `execute.attempt_number` | Same names | Copy exactly |
| `execute.deadline`, `execute.invocation` | Same names | Copy exactly, including optional invocation keys |
| `execute.projection` | `projection` | Copy all fields exactly, including digests, language/engine/WASI/interface versions, imports, budgets, grants and optional base |
| `execute.params` | `params` | Copy exactly, including path and optional HTTP parameters |
| `execute.execution_kind` | `execution_kind` | Required to equal `http` for this synchronous mapping |
| `execute.admitted_revision`, `execute.workspace` | Same names | Copy exactly after equality checks |
| `execute.activity` | `activity` | If present, copy exactly; no workflow behavior is implemented here |

The `revision`, `verified_projection` and `verified_identity` wrappers are local-only; their mapped
values travel through the existing upstream fields. Function ID is local-only.
Worker v1 claims describe execution identity, not an end-user principal; do not
invent a principal field or reinterpret issuer as a user. An adoption requiring a
transmitted function ID or user principal needs owner resolution because neither
has a dedicated field in execute v1.

No refusal code is introduced. Existing functions-api refusal-envelope contract
tests remain the authority; the imported worker mapping must not enlarge its
closed code set. Runtime pinning, authentication and fail-closed behavior belong to
Issue #2162. Async/redelivery remains with #1369 and is not unblocked by these artifacts.

## Delivery evidence

These are offline contract fixtures, not runtime or staging proof. Review can use
`git rev-parse HEAD` after merge to record the merged Falcone commit alongside the
manifest, fixture paths and `pnpm test:contracts` output. This checkout cannot
record a future merged commit. No queues, deployment or runtime enablement occurs.
Retain pinned versions after adoption and fix forward; unused artifacts can be
reverted through review.
