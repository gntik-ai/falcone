# Python Wasm alpha preflight

The owner import is pinned to falcone-serverless commit
`161ca217d7cd49606900581af3c5ef9b525cc1d9`, matrix revision 7.
`provenance.json` records SHA-256 and Git blob digests for every imported file;
`upstream/` preserves owner bytes unchanged. The Python profile remains disabled
for general qualification. Its embedded `januaryAlphaAllowance` has readiness
`pinned` for non-production compatibility only, with source builds and security
qualification false.

The import follows owner PR #522 (resolving #521). Compared with revision 6,
the matrix changes exactly `matrixVersion` (`6` to `7`) and
`profiles.python.evidence.januaryAlphaAllowance.windowStart`
(`2026-12-28` to `2026-12-23`). The schema updates its revision metadata and
window start constant. The owner matrix document updates the window and adds
its revision 7 review record; the compiler runtime configuration document is
byte-identical.
The imported exclusive end metadata remains `2027-02-01`; Falcone does not enforce it.
All compiler and component pins,
imports, readiness and qualification fields are unchanged. The separate #2169
json-transform fixture retains its original source commit.

## Refresh and verify

From this repository root, against a supplied owner checkout:

```sh
node scripts/import-python-wasm.mjs OWNER_CHECKOUT 161ca217d7cd49606900581af3c5ef9b525cc1d9
pnpm test:contracts
```

The importer reads Git objects at the immutable commit without altering the
owner checkout. Additional evidence paths must be referenced by the matrix's
Python evidence. Revision 7 references no separate evidence file paths, so the
import contains only the matrix, schema, matrix document and compiler runtime
configuration document. Owner documentation links are not additional matrix
evidence records. Never edit imported bytes to satisfy the consumer.

The owner tree has sample source, sample.wac, measured digests and evidence;
it contains neither the measured component bytes nor the raw compiler manifest.
No registry is contacted by the importer or preflight. The complete compiler
reference, sample component digest and sample size are copied into each report
from the allowance, without retrieving those artifacts.

## Eligibility and readiness

The preflight checks the owner's eligibility evidence with Falcone's local date policy:
valid revision 7 matrix, pinned allowance, complete compiler distinct from the
base (including its digest), exact request profile, toolchain version, Wasmtime
version, compiler image, component digest and size. Imports must be listed in
the allowance and the entry point must match. Optional runtime manifest,
projection and worker metadata must agree. These checks grant no interfaces.

Installation scope must explicitly be `non-production` and
`FUNCTIONS_NATIVE_ALPHA` must be `true`. Request fields cannot override either
installation setting. The UTC date comes from the platform clock, injectable
as a function in tests; it must be valid and at least the language's own `windowStart`.
Administrator decision, 1 January 2027: Functions have no end date on
non-production installations only. Missing dates and missing or invalid start
dates refuse. Production, missing and unknown scopes still refuse.

Supply JSON with a `request` object containing `profile`, `version`,
`wasmtimeVersion`, `compilerImage`, `componentDigest`, `componentSize`,
`entryPoint` and `imports`. Optional `runtime` contains the revision manifest
and projection; `worker` contains `engineVersion`, `wasiVersion` and
`interfaceVersion`. An optional final argument supplies component bytes for
digest and size comparison:

```sh
FUNCTIONS_INSTALLATION_SCOPE=non-production FUNCTIONS_NATIVE_ALPHA=true \
  node scripts/preflight-python-wasm.mjs inputs.json
```

The command exits 1 while readiness is false. Matching owner pins inside the
window give `alphaEligible: true`, `alphaReady: false` and
`COMPONENT_BYTES_MISSING`. Before the start date eligibility refuses. Supplying
bytes does not establish execution or readiness. Raw compiler manifest
verification is a separate operator-supplied proof; it requires no registry
access in this run. The [prebuilt alpha path](../../reference/architecture/python-prebuilt-alpha.md)
checks the imported compiler pin without changing these readiness claims.

## Recorded report and pending proof

`preflight-result.json` records an explicitly injected 2026-12-23 evaluation
with non-production scope and alpha opted in: eligibility true, readiness false,
and `COMPONENT_BYTES_MISSING`. It also records an injected 2027-01-15 evaluation
with the same result. Neither evaluation is real-component, raw-manifest or
staging verification. Tests are offline. The component record retains its
original owner-input commit `d7ced521` and source commit `7b911fb8`; no component
is rebuilt. The seed regression uses synthetic component bytes with that
committed record and the real installation preflight gate.

The report carries the complete compiler digest, measured component digest and
18,361,759-byte size, window and imported digests. Real component execution,
raw compiler manifest authentication and staging proofs remain pending
for operator verification and subsequent work. The merged PR identifier awaits platform publication.
The deployment order remains #2167, #2192, fresh #2162, #2168, then #2169.
With alpha off there is no runtime behavior change; this tool does not deploy.
Rollback reverts the import and preflight; retained revision pins are unchanged.

Imported Markdown is excluded from formatting lint because changing upstream
formatting would break its byte pins.
