# Prebuilt Python components for the January alpha

This path is exclusively for explicitly non-production installations during
2026-12-28 through 2027-01-31 UTC. General `python-wasi-v1` remains disabled.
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

Named worker hand-over, outside this change: per-revision signing, placing the
component and runtime-manifest files in the worker pod-local directory, and
mounting trust roots. Fetch does not launch a worker or claim end-to-end execution.

Rollback: turn off `FUNCTIONS_NATIVE_ALPHA`. Existing revisions remain inert;
the Knative path does not consume them. No upstream profile status or production
qualification requirement is changed.
