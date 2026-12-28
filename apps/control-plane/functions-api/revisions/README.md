# Immutable revision creation

`createRevisions(db)` consumes the queryable storage interface delivered by
issue #2147 at `4fb314ae351ce79fa53f10f7625e6faee2994dc9`. It belongs to the
Functions API in the repository's `apps/` layout.

`deploy(scope, inputs)` records a fully resolved v2 deployment, generating a
fresh revision ID for every call, including identical inputs. The caller supplies
verified tenant/workspace/function scope and explicit runtime mode, base, digests,
SBOM and provenance references. OCI records also require a function image digest.
Validation comes from the pinned v2 storage adapter; no fields are inferred.
`get(scope, revisionId)` returns the recorded contract value, including historical
v1 values without upgrading them. `update()` always rejects.

The contract commit is `23b0b5f2cf4495931762fc49c042d7c10df78256`.
Schema and fixture paths and SHA256 hashes are retained in
`../../revision-storage-pin.json` and checked on module load. Storage's published
identity digest stays unchanged; unique deploy IDs cover artifact-only changes
as well as code, profile, engine, WASI, interface, configuration, mode, base and
image changes.

This is an internal revision boundary, with no new HTTP route, rollout, queue,
run or OCI execution enablement. The frozen Functions API contract has no
revision retrieval route; contract tests exercise this boundary's returned
records and check mode/base compatibility with its configuration schemas.
No historical backfill is performed.

## Verified runtime artifact source

`deploy(scope, inputs, runtimeManifest)` is the write boundary for #2167. Its
producer supplies the complete declared manifest, including profile name/version,
imports, budgets, grants, effective configuration and digested provenance/SBOM
references. No build metadata is invented from the revision record. The store in
`../../revision-route-store.mjs` validates it against
`docs/contracts/worker-execution-api-dependencies/revision-runtime-manifest.schema.json`
and checks `artifactDigest` equals the revision's `artifact_digest` before writing
both in one INSERT. It never reads a profile matrix or enables a profile.

Migration `127-revision-runtime-manifest.sql` adds the nullable `runtime_manifest`
column. The existing immutable-row trigger refuses replacement, removal and later
attachment, including a second manifest for the same revision. Deploy without the
third argument preserves the existing behavior with `FUNCTIONS_NATIVE_ALPHA` off;
existing revision reads still return the unchanged v1/v2 record.

`createRevisionRuntimeReader(db)` in `../../revision-runtime-manifest.mjs` is the
verified runtime-artifact source required by the dispatch-envelope README.
Admission dispatch (#2162) must call the returned `readRuntime(verifiedScope, pinnedRevisionId)` with
verified tenant/workspace/function scope after pinning, before native dispatch. It returns
`{ revision, manifest, projection }`. Copy `projection` unchanged to both
`verified_projection` and `execute.projection` using #2172's mapping; use the returned
revision identity and mode on both sides. The reader validates the stored manifest
again, checks component/artifact digest equality, and validates the projection
against the pinned worker v1 projection schema. Budgets map camelCase manifest
names to worker snake_case names. Catalog bases split the stored `name@version` into worker `id` and `version`; BYO
bases are copied unchanged, and absent bases are omitted. Unmappable bases are
refused. Legacy records without a declared mode map to `wasm` only at this reader
boundary; unknown modes are refused.

Internal typed errors (`error.code`) refuse invalid scope, unknown or ambiguous
scoped revisions, missing/invalid manifests, digest mismatch and invalid worker
projections. Cross-tenant/workspace/function lookups return the same not-found error as
unknown IDs. No refusal returns a projection or falls back to fixtures, a current
function row or a default manifest. These errors do not extend the public Functions
API refusal code set. Schema bytes are verified against the vendored worker pin.

This change calls no worker and does not wire native dispatch. Keep
`FUNCTIONS_NATIVE_ALPHA` off during staging deployment; verify migration application,
healthy deployment and unchanged historical reads separately. After merge, record
the merged commit and test output alongside the store, reader and schema paths
above. Future #2162 consumes this reader; #2167 writes its manifest through deploy
using its imported non-production Python profile pin. Build intake #1404 remains separate.
Rollback consumers with the switch off and retain the additive column as inert
immutable data.

## Active revision binding

`createActiveRevisionBinding(db)` in `active-binding.mjs` exposes two internal
operations, used by the native Python deploy producer:

- `record(verifiedScope, revisionId, { expected_generation, cross_mode_opt_in })`
  appends a single 100-percent target through the existing route CAS. Start with
  expected generation zero; subsequent writes must supply the observed generation.
  Cross-mode opt-in defaults to false and retains the storage adapter's checks.
  Missing, foreign or non-v2 revisions refuse with existing `INVALID_REVISION`.
  A stale writer throws `ActiveRevisionConflict`; no retry overwrites newer state.
- `read(verifiedScope)` returns `{ revision_id, generation }`, or throws
  `ActiveRevisionNotFound` when there is no single active target. It reads only
  route history, never a mutable function row. The returned ID can be passed to
  `createRevisionRuntimeReader(db)` with the same verified scope.

These error classes introduce no public refusal codes or contract. The store
uses existing migration 126 and appends history without changing earlier rows.
The alpha Python deploy constructs both revision and binding boundaries with the
same transaction client, committing revision, manifest and binding together and
rolling back on any refusal. The scoped function row lock serializes deploys;
each new revision advances the generation. Identical redeploys return the existing
revision without changing the binding, even if a newer revision is active.
Functions deployed before this integration have no binding until a new revision
is created. Passing a pool does not make multiple calls atomic.
For #2162, resolve the binding under verified scope before reading its runtime
projection. Invoke integration is not enabled by this module. Weighted routing,
promotion and rollback remain separate work.

## Prebuilt Python alpha

The existing immutable writer remains unchanged. The alpha-specific producer in
`python-component.mjs` validates the imported non-production allowance, compiler
pin, source digest, component bytes and runtime mapping before persisting a
revision. It derives a scoped revision ID including the artifact and source
identities, so repeated identical alpha deploys return the existing record.
See [operator build, deploy and worker fetch](../../../../docs/reference/architecture/python-prebuilt-alpha.md)
for the prebuilt request, measured upload limit, provenance and named worker
hand-over. The general Python profile stays disabled.

### Alpha operator artifact signing (#2207)

The non-production Python deploy requires `FUNCTIONS_NATIVE_SIGNING_KEY_PATH`
(a readable mounted PEM Ed25519 private key), `FUNCTIONS_NATIVE_SIGNING_KEY_ID`
(1–128 ASCII letters, digits, hyphens or underscores), and
`FUNCTIONS_NATIVE_SIGNING_BUILDER` (the builder identity). Production and unknown
installation scopes refuse before accessing signing configuration. With
`FUNCTIONS_NATIVE_ALPHA` off the existing deploy path reads no signing settings.
Key loading errors name the setting and never include file contents or parser errors.
No private key belongs in a revision, response, log, or worker pod.

Each revision signs the pinned worker contract's ordered provenance with Ed25519,
using `falcone.function-artifact.v1`, a NUL byte, and compact UTF-8 JSON. Objects
are scoped by tenant, workspace and function, with `<hex>.wasm` and
`<hex>.signature.json` beside each other. The existing authenticated worker fetch
`GET /v1/platform/functions/{actionId}/components/{digest}` serves the component;
append `.signature.json` to the `sha256:<hex>` digest to fetch its signature with
the same identity and scope checks. Existing #2167 revisions gain a signature on
redeploy without creating a revision; repeated deploy preserves an existing signature.

Operator hand-over before enabling staging: generate the key pair, create the
Secret and its read-only mount in `gntik-ai/falcone-charts`, and configure the three
settings above. Mount the worker trust root read-only at
`/etc/falcone/artifact-trust-roots/<key_id>.json`: the closed JSON object
`{public_key, builder}`, where `public_key` is an array of 32 public Ed25519 bytes
and `builder` equals the configured signing builder. Arrange delivery of both
artifact files to the worker's pod-local artifact directory. These provisioning
steps are outside this repository change. Keep the switch off by default; this
path is not for production.

The beta worker manifest is `GET /v1/platform/functions/components`. It uses the
same verified, workspace-bound service identity as component fetch, and remains
behind the non-production Python alpha gate. Scope comes exclusively from the
verified identity. The response is `{generation, components, omitted}`; each
component has `action_id`, `revision_id`, `digest`, `size` (bytes), and `active`.
Only allowlisted native Python revisions of existing Functions are included.
Each Function's active revision precedes its previous distinct active revision.
Revisions are ordered by latest publication time, with active entries and action
ID breaking ties.
`FUNCTIONS_NATIVE_POOL_BYTES` bounds the sum of listed sizes (default 512 MiB).
Revisions that do not fit are skipped and counted in `omitted`.

The generation hashes the returned components and omitted count; unrelated
changes and repeated publication of an unchanged active revision leave it stable.
The quoted generation is the ETag. `If-None-Match` returns 304 when it matches.
Sizes come from digest-verified immutable build evidence, without fetching Wasm
bytes. The synchronizing container and worker changes belong to their owners.

Signatures are also stored per revision. When several revisions have identical
component bytes, the digest-based signature route returns the active revision's
signature. Legacy digest-only signatures remain readable when their provenance
matches the selected revision. A worker refusal with `execution_failed` and
`artifact_unavailable` waits and retries the identical execution envelope using the
same backoff and shared bound as worker capacity refusals: at most 30 seconds from
the call start or its deadline, whichever is earlier. If the last refusal at that
bound is artifact unavailability, the platform returns HTTP 503, code
`REVISION_STARTING`, retryable true, and `Retry-After: 2`, and stores no failed
user activation for this readiness refusal.
Turning the switch off leaves signature objects inert. Removing the Secret
refuses alpha deploys.

Validation here covers cryptographic interoperability and scoped storage, using
in-memory generated test keys. Real worker loading is **not verified** without an
operator-supplied worker, both files and mounted trust root. On staging, independently
verify the fetched signature and provenance against the revision read back, then
verify loading on that worker before claiming end-to-end success.
