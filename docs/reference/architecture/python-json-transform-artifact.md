# Python json-transform alpha artifact

Issue #2220 follows the administrator's revised acceptance of 21 December 2026:
**compilation reproducibility unproven**. CI builds once; deployment must consume
that exact artifact by OCI digest. No byte-identical Python rebuild is claimed.
This is non-production compatibility work, with no security qualification.

## Pinned inputs

The committed [component record](../../../tests/fixtures/python-alpha/component-record.json)
beside the fixture names its source repository, full `7b911fb` commit and path,
the assembled journey source SHA256, compiler version, complete compiler image,
dependency lock, WIT, composition recipe and local bridge digests.
The three existing owner fixture files are unchanged.

`scripts/lib/python-alpha-source.mjs` assembles the source for both #2169's
journey and `scripts/build-json-transform-component.mjs`. The unit regression
compares the file written for compilation with the journey's source and its
original adapter bytes. The local `component/app.py` bridge implements the
generated handler protocol by calling that assembled source's JSON `handle`.
It does not bypass the journey adapter by calling the owner's byte handler.

The owner inputs come from `gntik-ai/falcone-serverless` at
`d7ced5210902eea6ceb76faa2b6eebbceda5c248`:

- `worker/wit/host.wit`, copied unchanged.
- `worker/qualification/python/sample.wac`, copied unchanged.
- `worker/qualification/python/requirements.lock`, copied unchanged; the
  componentize-py 0.25.1 wheel has no transitive dependencies.

The compiler image and lock digest match the imported owner matrix under
`docs/contracts/python-wasm/upstream/`. Compilation uses the complete image by
digest on linux/amd64, without networking, and verifies its embedded lock.
The workflow installs wac-cli 0.12.0 and wasm-tools 1.240.0 with their published
Cargo locks. It generates bindings, compiles with `--stub-wasi`, and applies the
owner's handler-only composition. wasm-tools validates the resulting bytes and
the checker requires exactly all eight owner imports and only the handler export.
Changed source or build input bytes fail the pin check before compilation.

## Publication and measured record

`.github/workflows/python-json-transform.yml` runs for PRs and main pushes.
PRs compile and validate but cannot publish. Only a main push in
`gntik-ai/falcone` publishes, using its own `GITHUB_TOKEN` with packages write
permission. Credentials stay in memory; authenticated requests are restricted
to `ghcr.io/gntik-ai/in-falcone-fn-runtime`. Nothing is signed here.
The component shares the existing staging runtime package's public visibility
and repository permissions. Its `python-json-transform-run-<run-id>-<attempt>`
tag is separate from staging and release image tags; no existing image version
is overwritten. Deployment uses the OCI digest, never an image tag.

The publisher uploads the validated `component.wasm` as a single uncompressed
`application/wasm` layer. Its SHA256 is the artifact id. Manifest annotations
include that id, fixture commit, compiler version and CI run. The OCI config
retains the pinned inputs, measured artifact id and CI identity. Consumers can
recover that record from the immutable manifest's config after Actions artifacts
expire. The OCI digest identifies the manifest, not the component layer.

Before uploading, an anonymous token exchange and tag-list read confirm the
staging package is already public. After publication, that anonymous session
pulls the manifest by digest, the component layer and config. All three SHA256
values are verified.
A private package or mismatched download fails the check. Reusing the existing
staging package avoids creating a package with GitHub's default private
visibility, which `GITHUB_TOKEN` cannot change through the supported Packages
API. The workflow never treats an authenticated pull as proof of public
availability.

The committed record deliberately has null `artifactId`, `ociDigest` and `ci`:
those values follow the main CI run and are not invented or copied from the
owner's different measured sample. Every build writes
`python-component-build/component-record.json`; successful publication fills in
the OCI digest, exact reference and anonymous verification result. The workflow
preserves this measured record, component, assembled source and inspected WIT in
the repository's Actions artifact
`python-json-transform-<run-id>-<attempt>` for 90 days. The successful main run's
summary prints both the OCI reference by digest and artifact id. Download that
run's record for the falcone-charts handoff; the committed pending record alone
is not a deployable artifact pin.

## Verification and rollback

Run the local source, metadata and registry transport regressions with:

```sh
node --test tests/unit/python-alpha-component.test.mjs tests/unit/python-alpha-evidence.test.mjs
```

The full build requires Docker with access to the pinned public compiler image,
wac-cli 0.12.0 and wasm-tools 1.240.0:

```sh
node scripts/build-json-transform-component.mjs python-component-build
```

Publication and anonymous registry verification run in GitHub checks. Local mock
transport tests do not establish live publication or staging execution.
falcone-charts pins the successful main run's OCI digest, verifies the component
layer's recorded artifact id and places `<artifact id>.wasm` for the worker.
Then #2169's journey must return the fixture's `cases.json` result on staging.
Pool, fetcher and ConfigMap changes remain in falcone-charts.

Revert this change to stop future publication. Retain the published immutable
version; deletion belongs to the administrator.
