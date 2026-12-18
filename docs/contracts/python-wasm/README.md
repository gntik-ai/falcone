# Python Wasm alpha preflight

Issue #2184 delivers the importer and deterministic preflight. It does not
qualify Python for production, select a compiler or execute staging deployment.
The authentic owner revision is
`9a103abbd1e2e6b7a3ec627df0df2b292206c218`. `provenance.json` records exact
SHA-256 and Git blob digests; `upstream/` preserves owner bytes. The Python
profile is disabled, with unqualified versions and empty evidence. No owner
allowance or complete compiler image pin is published in this import.

## Refresh and verify

From this repository root, against a separately supplied owner checkout:

```sh
node scripts/import-python-wasm.mjs OWNER_CHECKOUT IMMUTABLE_COMMIT
node scripts/preflight-python-wasm.mjs
```

The importer reads Git objects at the exact 40-character commit, never edits the
owner checkout and never builds an image or installs a toolchain. Review and pin
the refreshed provenance in the frozen contract test. Optional additional
`docs/...` arguments import allowance and evidence files at that same revision.
Do not edit upstream bytes to satisfy the consumer. Supersede incorrect evidence
with a new immutable import; retain previously referenced revisions in Git.

The second command currently exits 1 with `OWNER_ALLOWANCE_NOT_PUBLISHED` and
`COMPILER_PIN_MISSING`, plus missing installation scope and alpha switch. Its
actual output is recorded in `preflight-result.json`. This expected refusal is
not a failure to deliver the implementation.

## Allowance integration boundary

The pending owner artifact is read at
`docs/contracts/python-alpha-allowance.json`. This is a proposed consumer shape,
not published owner evidence. Reconcile it with the published owner contract
before importing any future allowance. Required fields are:

- `profile`: exactly `python-wasi-v1`; `profileVersion`: exact semantic version.
- `scope`: exactly `non-production`.
- `decision`: `administrator:2026-12-18:python-january-alpha`.
- `securityQualification`: `pending`; policy approval is separate from results.
- `toolchain`: exact `python`, `compiler`, `wasmtime`, `wasi`, `interface` versions.
- `supportedImports`: explicit array; `entryPoint`: exact entry point.
- `compilerImage`: complete compiler image reference ending in `@sha256:...`.
- `evidence`: records with `kind`, owner `path` and `digest` (`sha256:...`).

Evidence must include separate `policy-approval`, `compiler-acceptance` and
`compatibility` records. Compatibility records require `result: passed`, exact
`compilerImage`, `componentDigest`, `toolchain`, `imports` and `entryPoint`.
Approval records require `result: approved`, the exact `decision`, `profile`
and `scope`; compiler acceptance also binds `compilerImage`. Compiler acceptance
is a separate administrator decision. A base image digest
cannot replace the complete compiler manifest digest. Synthetic evidence is
only for tests and cannot establish live readiness.

For a real component, supply an input JSON document with `runtime` containing
the scoped #2183 reader's `manifest` and `projection`, `toolchain`, `entryPoint`
and `worker` containing `engineVersion`, `wasiVersion`, `interfaceVersion`.
The preflight reuses the #2172 projection schema and #2183 manifest validator.
The second argument is the raw complete compiler OCI manifest whose bytes are
hashed, not a tag, base image digest or claimed verification boolean. The final
argument supplies actual component bytes, also hashed against the runtime digest:

```sh
FUNCTIONS_INSTALLATION_SCOPE=non-production FUNCTIONS_NATIVE_ALPHA=true \
  node scripts/preflight-python-wasm.mjs inputs.json compiler-manifest.json component.wasm
```

Installation scope must be explicitly configured by the operator. Production
and unknown scopes refuse the allowance. Normal production qualification is
unchanged; no enabled flag grants production permission through this preflight.

## Delivery and deployment evidence

The report separates `implementationDelivered`, `alphaEligible`, `alphaReady`,
`realComponentVerified`, `stagingExecuted` and `productionQualified`. Synthetic
policy evaluation always leaves real readiness false. Staging and production
qualification are never asserted by this tool. Built-component verification
and staging execution remain pending. The merged PR identifier is pending the
platform publication; record it with the source revision, imported digests,
compiler reference and actual passing real preflight when those exist.

Keep #2167 closed until immutable owner allowance and accepted compiler inputs
are imported and a real preflight passes. Return #2167 ahead of #2168; #2168
also waits for #2162. Upload/fetch/deploy, invocation, catalogs and async
redelivery remain with their separate issues. No fallback is enabled.

Imported Markdown is excluded from formatting lint because the upstream matrix
document contains a repeated blank line; changing it would break the byte pin.
