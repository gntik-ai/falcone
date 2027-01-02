# Prebuilt Python components for the January alpha

This path is exclusively for explicitly non-production installations during
2026-12-23 UTC onward, with no end date (administrator decision, 1 January 2027). General `python-wasi-v1` remains disabled.
The immutable imported owner matrix, compiler digest and toolchain pins are in
[the owner evidence](../../contracts/python-wasm/README.md).
This implements artifact intake and retrieval, with no production or security
qualification claim. Platform source builds remain disabled.

For #2169's pinned json-transform workload, use the
[GitHub-built artifact workflow](python-json-transform-artifact.md), not the
operator helper below. It records and publishes the exact journey source's
component by digest. Compilation reproducibility unproven; the measured artifact
and OCI digest follow the main CI run.

## Operator build

Use only pure-Python standard-library code. The function's registered source must
already exist, with a Python runtime and `handle(params)` entry point. An existing
entry point can use a thin adapter; record its original name and adapter digest.
No dependencies are installed and no toolchain is built by this run.

The administrator supplies the approved owner adapter from the compiler recipe
at `5c1a41b501921762a8503e02d74c89fe74fa2eea`. Its directory contains `wit/`
(the unchanged `function` world), `app.py` (typed handler adapter importing
`source`), and `component.wac` (the approved handler-only composition, referring
to `/output/guest.wasm`). Preserve the owner's stub-WASI and composition recipe;
a raw componentize-py output is not the final function component. The adapter
must map the original entry point to `handle(params)` and preserve all eight
owner imports. Do not generate substitute WIT or fetch a newer contract.

The administrator preloads the trusted image by its complete digest on the
operator machine. The helper uses `--pull=never`, disables build networking,
and runs the existing toolchain in that image:

```sh
node scripts/build-python-alpha-component.mjs \
  ./existing-function.py ./approved-owner-adapter ./python-build handle
```

The image is
`ghcr.io/gntik-ai/falcone-python-alpha-compiler@sha256:d8c54a30e451fe5b96d44755b8fe8d05175ac91d8fa3a635763512ee398e31f4`.
Imported versions are componentize-py **0.25.1**, embedded CPython **3.14.0**,
and Wasmtime **49.0.5**. The helper records exact source/component SHA256 digests,
wrapper/composition digests, compiler reference, recipe commit and imported
allowance provenance in `python-build/build-evidence.json`. Retain that file,
the component, the adapter and the operator's SBOM. The Python rebuild is not
claimed byte-reproducible. This command has not been run without those
operator-supplied inputs; raw compiler-manifest verification is outside this run.

## Installation and deploy

Apply existing revision storage migrations 126 and 127. Provision a private
object-storage bucket, inaccessible to tenant storage APIs, and configure:

- `FUNCTIONS_INSTALLATION_SCOPE=non-production`
- `FUNCTIONS_NATIVE_ALPHA=true` (default remains off)
- `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST` with explicit existing function IDs
- `FUNCTIONS_NATIVE_ARTIFACT_BUCKET` with that private bucket
- `FUNCTIONS_NATIVE_WORKER_SUBJECT` with the worker's authenticated JWT subject

Production, unknown scope, expired allowance, absent owner allowance and
missing/mismatched compiler pins refuse before artifact or revision writes.
The measured owner example is 18,361,759 bytes; the upload limit is the next
MiB, **18,874,368 bytes**. The alpha deploy JSON limit allows base64 expansion
plus 1 MiB metadata. Oversize component refusals name the component byte limit.

PATCH the existing `/v1/functions/actions/{actionId}` route, with the normal
workspace write authorization, `actionName`, and `prebuiltComponent`:

```json
{
  "runtimeMode": "wasm",
  "profile": "python",
  "artifactDigest": "sha256:<component hex digest>",
  "sourceDigest": "sha256:<original Python source hex digest>",
  "componentBase64": "<base64 of component.wasm>",
  "build": "<build object from build-evidence.json>",
  "manifest": "<complete runtime manifest object described below>"
}
```

The strings standing for objects above must be replaced with JSON objects.
Source is read from the locked current function row; prebuilt deploy neither
updates that source nor changes its Knative service. The build entry point is
`falcone:host/handler@0.2.0#handle`. Set `wrapper` to null for an unwrapped
`handle` entry point, or record `originalEntryPoint` and the wrapper `digest`.

Supply the complete
[pinned runtime manifest](../../contracts/worker-execution-api-dependencies/revision-runtime-manifest.schema.json):
`manifestVersion: "1"`, matching `artifactDigest`,
`languageProfile: { "name": "python", "version": "0.25.1" }`,
`engineVersion: "49.0.5"`, `wasiVersion: "0.2.0"`,
`interfaceVersion: "0.2.0"`, all eight allowance `imports`, positive
`budgets`, `effectiveConfiguration`, digested `sbom` and `provenance` references.
The intake retains the supplied build evidence and replaces the provenance
reference with its scoped, content-addressed evidence object.

The Python example imports all four capability-bearing interfaces; each needs
an authorized, nonempty grant. For example (narrow these to the function):

```json
[
  { "family": "storage", "interface": "falcone:host/storage@0.2.0", "scope": { "prefixes": ["alpha/"] } },
  { "family": "http", "interface": "falcone:host/http@0.2.0", "scope": { "hosts": ["example.com"] } },
  { "family": "event", "interface": "falcone:host/events@0.2.0", "scope": { "topics": ["alpha-test"] } },
  { "family": "workflow", "interface": "falcone:host/workflows@0.2.0", "scope": { "targets": ["alpha-test"] } }
]
```

Logging, cancellation, progress and invocation-context need no grant. No new
grant family or worker contract is introduced.

The response contains the immutable revision identity, verified manifest and
pinned worker v1 projection. Profile is `python`; the v2 `code_digest` is the
source digest and `artifact_digest` is the component digest. Identical deploys
reuse the same scoped revision; changes to source, artifact or runtime inputs
produce a different identity. Existing revisions are never rewritten. The
frozen #2147 identity algorithm remains unchanged; alpha uses a separate
content-derived revision ID to include both digests. Object uploads precede the
revision INSERT; a storage/database failure can leave an unreferenced object.
There is no garbage collection in this alpha.

## Worker fetch and staging check

GET `/v1/platform/functions/{actionId}/components/{digest}` with the configured
worker service-account Bearer token. The digest includes the `sha256:` prefix.
Verified JWT tenant and singular workspace bindings must match the revision;
request headers or query parameters cannot override them. The response is
`application/wasm`, after checking the stored bytes against the digest. Missing,
foreign, non-Wasm and non-Python revisions never grant access. No presigned URL
or unauthenticated bucket access is returned.

### Beta workspace component synchronization (#2284)

The falcone-charts synchronizing container can call
`GET /v1/platform/functions/components` with the same worker service identity.
Only its verified tenant and workspace are used; users, developers and other
service identities are refused. This remains gated to the non-production alpha.
The response is `{generation, components: [{action_id, revision_id, digest, size,
active}], omitted}`. It lists each native-eligible Python Function's active
revision followed by its previous distinct active revision, newest first.
`FUNCTIONS_NATIVE_POOL_BYTES` limits the sum of listed sizes in bytes (default
512 MiB); revisions that do not fit are skipped and counted in `omitted`.

`generation` changes exactly when the returned components or omitted count
changes. Its quoted value is the `ETag`; a matching `If-None-Match` returns 304.
Signatures are stored per revision. Append `.signature.json` to the digest on
the existing component fetch route to fetch a signature. When revisions share
component bytes, that route returns the active revision's signature, allowing
same-bytes redeploys.

If the worker refuses an invocation only because its component is not loaded
(`artifact_unavailable`), the API returns 503 `REVISION_STARTING` with
`retryable: true` and `Retry-After: 2`. The platform makes no second worker call
and records no failed user invocation. See the
[refusal contract](../../contracts/serverless/functions-api/refusals.v1.3.md)
for the response envelope. The synchronizing container and worker changes remain
with their respective owners.

After deployment on falcone-staging, build one standard-library-only example,
deploy it, inspect the response and scoped revision read for source/artifact
digests and profile `python`, then fetch the artifact using the worker identity
and compare its digest. Record actual results separately; local synthetic-byte
tests do not prove Python execution or staging readiness.

Run the real-component regression with operator-provided files:

```sh
PYTHON_ALPHA_COMPONENT_PATH=/operator/component.wasm \
PYTHON_ALPHA_SOURCE_PATH=/operator/source.py \
  node --test tests/contracts/python-component.contract.test.mjs
```

Without those files the real-component test visibly skips. It verifies the
component against the imported owner's measured digest; no binary is downloaded.

Named worker hand-over, outside this change: placing the
component and runtime-manifest files in the worker pod-local directory, and
mounting trust roots. Fetch does not launch a worker or claim end-to-end execution.

Rollback: turn off `FUNCTIONS_NATIVE_ALPHA`. Existing revisions remain inert;
the Knative path does not consume them. No upstream profile status or production
qualification requirement is changed.

## Staging proof seed and chart inputs

The staging seed reads `ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE` (exactly 64
lowercase hexadecimal characters with no newline) and
`ALPHA_PROOF_COMPONENT_OCI_DIGEST` (the #2220 manifest `sha256:...` in
`ghcr.io/gntik-ai/in-falcone-fn-runtime`). Secrets stay in memory and must never
appear in ids.json, evidence or chart values. Anonymous OCI pulls verify SHA256
for the manifest, config and component layer independently.

The registered client id is exactly
`sa-alpha-proof-fetcher-<alpha-functions workspace id>`. It has fixed tenant and
workspace claims, the configured audience, RS256 and no realm role. Registration
and fetch are limited to the native alpha, non-production installation and
falcone-staging proof gates. The configured worker subject remains supported.

Set the control plane's `FUNCTIONS_NATIVE_ALPHA_IDS_FILE` to the seed ConfigMap's
mounted `ids.json`, mounted as a directory without `subPath`. Its `allowList` is
read on every admission check and invalid or unavailable files fail closed.
Without this setting the environment allow-list is unchanged. The charts handoff
must share the mounted fetcher secret with the seed and worker and delay the
worker pool until component deployment has succeeded.

The seed derives the build and complete runtime manifest from the verified OCI
config, committed owner allowance and the administrator decision of 21 December
2026 for json-transform only. Budgets are fuel 100000000, timeoutMs 30000,
memoryBytes 268435456 and maxHostCalls 1, based on the owner's revision 5
`worker/tests/profile_python_runtime.rs`, `worker/qualification/python/README.md`
and `docs/contracts/worker-execution-api/execution-api-v1.md`. Grants cover the
four capability-bearing imports: storage prefixes `alpha-proofs/json-transform`,
HTTP hosts `json-transform.invalid`, event topics `alpha-json-transform` and
workflow targets `alpha-json-transform`. Nothing serves these scopes. The other
four imports need no scope; `effectiveConfiguration` is `{}`.

For this alpha the SBOM reference is the published OCI config blob,
`oci://ghcr.io/gntik-ai/in-falcone-fn-runtime@<manifest digest>#config`, with its
verified SHA256 digest. It records pinned build inputs; no separate SBOM document
is produced. Producer provenance references the verified manifest digest.

The seed PATCHes json-transform with `prebuiltComponent` before workers start.
Repeating the seed reuses the same revision and signature without writes. The
proof runner reuses that active revision in its deploy-components step and checks
its source digest and Python Wasm profile, without redeploying source or
components. The seed records the verified artifact digest in ids.json so the runner also
checks the reused artifact. Existing seeds may supply an optional expected
artifact digest in the function settings.
Standalone staging runs retain their explicit component/payload file inputs.
Do not start a pool merely because ids.json exists: require seed success.

The ids ConfigMap volume must set `optional: true` so the control plane can
start before the first seed creates it. A missing ids.json refuses admission
until the kubelet syncs the volume. Propagation can take a minute or more; the
seed retries only `FUNCTION_NOT_ALLOWLISTED` every five seconds for up to three
minutes, then reports `ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT`. Other deployment
errors fail immediately. Keep worker pools stopped until the seed succeeds.
