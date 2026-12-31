# Functions API contract v1

`openapi.v1.yaml` is the frozen Functions API contract, version `1.0.0` (OpenAPI 3.1). It is derived from
Falcone's own source-defined Functions family contract,
`apps/control-plane-executor/openapi/families/functions.openapi.json`, which is the route-level inventory
for this contract. Every path, method, API version, parameter, schema, response, security requirement,
pagination rule and idempotency rule in that file is preserved unchanged. The contract only adds optional
fields; nothing is removed, narrowed or widened.

No runtime component consumes this contract yet. The facade and CLI tasks pin major version 1 when they do.

The source family also contains the later native beta call/settings extensions from
issue #2292, the native capacity refusal from #2354, and the native workspace secrets
from #2383 (deployment warnings and the `SECRET_IN_USE` refusal of a secret deletion). The frozen v1 parity suites use the explicit legacy inventory view in
`tests/contracts/functions-api/support.mjs`; current native fields and the 64 MiB
minimum are verified separately in `tests/unit/native-function-settings.test.mjs`.

## What v1 adds

| Where | Addition |
| --- | --- |
| `FunctionExecutionConfiguration`, `FunctionActionExecutionConfiguration`, `FunctionDefinitionPayload` | Optional `runtimeMode`: `wasm` or `oci`, default `wasm`. `runtime` keeps its type and enum. |
| The same three schemas | Optional `base`: a `oneOf` discriminated on `kind`. |
| `FunctionProvisioningState` | Optional `runtimeMode` (`wasm` or `oci`) and optional `failureReason`. `FunctionLifecycleState` is unchanged. |

### `base`

- `kind: catalog` requires `kind`, `id` and `digest`. `id` is `name@version`: a lowercase DNS-label name, `@`,
  then a SemVer 2.0 version without build metadata. `digest` is `sha256:` followed by 64 hex characters.
- `kind: byo` requires `kind`, `image_digest`, `signer_identity` and `attestation_ref`.
- Omitting `base` selects the per-mode, per-language default alias. It targets an enabled base and is
  resolved and pinned at deploy. `default` is not a `kind` value.

### Errors

The three new errors use the existing `ErrorResponse` envelope. `ErrorResponse.code` keeps its pattern
`^GW_[A-Z0-9_]+$` and has no enum. The reason is carried in `detail.reason`, and `retryable` is `false`.

| `code` | `detail.reason` | `retryable` |
| --- | --- | --- |
| `GW_OCI_NOT_AUTHORIZED` | `oci_not_authorized` | `false` |
| `GW_BASE_DISABLED` | `base_disabled` | `false` |
| `GW_BASE_MISMATCH` | `base_mismatch` | `false` |

`FunctionProvisioningState.failureReason` uses the same lowercase names (`oci_not_authorized`,
`base_disabled`, `base_mismatch`) and is marked `x-extensible-enum: true`. It is the only extensible enum in
the contract.

## Versioning rule

- A minor revision (`1.x.y`) is backward compatible. It may add optional fields, or add values to an enum
  marked `x-extensible-enum: true`. Clients treat a value they do not know in such an enum as a generic,
  non-retryable failure.
- A minor revision may also add refusal mappings within the existing open string code/reason schemas,
  using an existing status and envelope, while preserving all previously documented code meanings.
- Any other change needs a new major version. This includes new `runtimeMode` values, new `base.kind` values,
  and any narrowing or widening of an existing property.
- Beta exception for issue #2332, revision `1.5.0`: `FunctionAction.activeVersionId` may be nullable, and
  `FunctionAction.status` and `FunctionLifecycleState` may add `building` and `build_failed`
  without `x-extensible-enum`. This corrects the false Active state before the first successful build;
  clients consuming this beta revision must handle both states and a missing active version.
  This exception does not apply to other properties or revisions.
- `info.version` must be semver with major exactly `1`.

## `oci` is defined, not enabled

Defining `runtimeMode: oci` in v1 does not enable it. The facade refuses `oci` with `GW_OCI_NOT_AUTHORIZED`
(`detail.reason: oci_not_authorized`) until all of these exist:

- OCI authorization (OCI-01);
- OCI base validation, including BYO validation (OCI-02);
- OCI isolation evidence (OCI-07);
- a preflight that confirms NetworkPolicy enforcement in the target cluster.

## Out of scope for v1

- Facade and CLI implementation (API-01.t2, API-01.t3).
- Async `202` and activation-ID semantics (INV-01).
- Lifecycle states and console status (API-03).
- OCI authorization, BYO validation, catalog visibility and lifecycle (OCI-01, OCI-02, CAT-04, CAT-05), and
  further base error reasons.
- Surfaces the family file does not define. The contract creates no routes for them.
- Raw Knative APIs and URLs.

## Parity tests

`pnpm run test:contracts` runs `tests/contracts/functions-api.contract.test.mjs`, which loads the suite in
`tests/contracts/functions-api/`. The suite compares this contract with the inventory keyword by keyword,
including any keyword placed beside a `$ref`. The only allowed differences are the optional properties
listed above. A later edit to the family file therefore fails the suite until v1 is regenerated or revised.
The single inventory path constant is `INVENTORY_PATH` in `tests/contracts/functions-api/support.mjs`.

## Sources

- ADR 0010, `docs/adr/0010-oci-execution-mode-and-base-catalog.md`, in `gntik-ai/falcone-serverless` at
  `784ce45268d7c531422ea1ebd6af5e38af71da7f`.
- Design document, `docs/falcone-serverless-design.md`, in `gntik-ai/falcone-serverless` at
  `784ce45268d7c531422ea1ebd6af5e38af71da7f`.

## Manifest refusal revision

[Refusal mapping 1.1.0](refusals.v1.1.md) defines the compatible revision for
Issue #2150 and the required #1363 scope/version transition. The retained frozen
`openapi.v1.yaml` remains version 1.0.0; `openapi.v1.1.yaml` is the proposed
1.1.0 publication artifact. Further reasons listed there are in scope only for
that revision, with no runtime implementation or visibility changes.

## Committed activation revision

[Committed activation API 1.2.0](activations.v1.2.md) adds async submission and
scoped result retrieval in `openapi.v1.2.yaml`. It preserves both pinned earlier
revisions and all existing operations, sync fixtures and error envelopes.

## Synchronous revision refusal revision

[Synchronous invoke revision refusals 1.3.0](refusals.v1.3.md) defines identical
missing and cross-scope revision responses for #2198. #2162 pins 1.3.0 after
reviewed publication and administrator acceptance. `openapi.v1.3.yaml` preserves
the 1.2.0 schemas and operations; `refusals.v1.3.json` retains the 1.1.0 catalog
fixtures and adds the two revision refusal fixtures.

## Functions pool refusal revision

[Synchronous invoke refusals 1.4.0](refusals.v1.4.md) adds `409 NO_FUNCTIONS_POOL` on the invocation
route in `openapi.v1.4.yaml` for #2294. It preserves the 1.3.0 operations and refusal fixtures.

[Synchronous invoke refusals 1.5.0](refusals.v1.5.md) adds `409 FUNCTION_NOT_BUILT`
for a Function without an active revision binding. `openapi.v1.5.yaml` also documents
the serving revision and latest build summary in action responses for #2332.

[Synchronous invoke refusals 1.6.0](refusals.v1.6.md) adds the native worker
`503 busy` capacity refusal, including an unreachable worker, with `Retry-After: 1`.

## Function update preparation revision

`openapi.v1.7.yaml` is revision `1.7.0` for #2388. After a successful build of an update, the new version is
prepared by the workers while the previous version keeps answering.

- `FunctionBuildSummary.status` adds `preparing`. The build ends as `succeeded` when the new version takes
  over, or `failed` with a `code` and `message` while the previous version stays active.
- `FunctionBuildSummary.versionNumber` is the Function version of the build.
- `FunctionAction.preparingVersionNumber` is the version being prepared, or null.
- `FunctionAction.activeVersionNumber` is the version that answers, or null when no earlier component answers
  (first deployment). A new component for the version that already answers shows that number in both fields.
- A preparation belongs to the version with the code and settings it was made from. A prebuilt component
  after a rollback belongs to the restored version. If the definition changes before the preparation ends,
  nothing is activated and the build fails with `DEFINITION_CHANGED`.
- `latestBuild.previousVersionServing` is false for a first deployment, which is routed while it is prepared.
- While a newer definition or build is pending, or after it failed, the version that still answers has
  `rollbackEligible: true` and the Function has `rollbackAvailable: true`. A rollback to it restores its code
  and settings and supersedes the pending build, which never becomes active.
- With source builds off, a Function whose latest build record is the preparation of a prebuilt component
  reports these fields too, and its builds route lists those records. Otherwise the route answers 404 as before.

Beta exception: `preparing` is added to the build status enum without `x-extensible-enum`, as `building` was
in 1.5.0. Clients of this beta revision must treat it as a build still in progress. The exception does not
apply to other properties or revisions.

## Function Internet access revision

[Internet access 1.8.0](internet-access.v1.8.md) documents
`execution.allowedHosts`, version grants, installation switches and HTTP failures
for #2385. `openapi.v1.8.yaml` adds the host list without changing earlier revisions.

## Background calls

Issue #2435 extends the source family without a new contract revision here: activation states `accepted`,
`completed`, `not_started` and `result_unknown`, the `accepted` acknowledgement status, and the `409`, `429`
(with `Retry-After`) and `503` answers of an accepted call. The frozen v1 comparison removes these additions
in `loadFrozenV1Inventory()`.
