# Language profile matrix

Contract: ctr-language-profile-matrix

The [matrix](language-profile-matrix.json) and sibling
[JSON Schema](language-profile-matrix.schema.json) publish the Wasm language
qualification boundary required by WAS-03 and FR-WAS-05. They define data only;
there is no runtime loader or enablement gate in this change. See
[design §6, Language enablement](../falcone-serverless-design.md#language-enablement)
and the [AGENTS.md hard rules](../../AGENTS.md#hard-rules-design-6-do-not-relax-without-an-accepted-adr).

## Versioning and compatibility

`matrixVersion` identifies an immutable published matrix revision. It is a
non-empty string; revision `1` was the initial seed and revision `2`
adds the diagnostics `WASM-PACKAGE-NOT-IN-CATALOGUE` and `WASM-UNSUPPORTED-API` and the
WASI version literal `none`. Revision `3` adds disabled .NET and Java profiles. Revision `4` records the January Python non-production allowance separately from qualification. Revision `5` pins the published compiler and measured, reviewed json-transform sample. Publish a new revision whenever
profile pins, capability ceilings, diagnostic meanings, evidence or lifecycle
policy change. Consumers must pin a revision and explicitly revalidate before
adopting another. Never silently reinterpret an existing revision or profile id.
Breaking contract changes need a new schema identifier and coordinated consumer
migration. Diagnostic codes are stable after publication.

Enabled profiles require exact versions in three-part version notation, with
optional prerelease/build identifiers, for the runtime, WASI, toolchain and
package catalogue. Ranges and floating aliases are rejected. Disabled profiles
may use the literal `unqualified` for choices not yet made. `wasiVersion` alone
also accepts the literal `none`, for a profile whose final component imports no
WASI interface at all (enabled profiles included); it never applies to another
version field. The seeds' Wasmtime
version is `48.0.12`, cross-checked against the workspace's exact dependency pin;
this pin alone makes no language compatibility claim. A package catalogue
revision must identify an immutable list of supported packages and exact package
versions; unsupported packages are rejected, never installed through a hook.

## Fields

Every profile field is required even while disabled. Empty lists and an empty
evidence object make the absence of qualification explicit.

| Field | Meaning |
| --- | --- |
| `matrixVersion` | Immutable revision of this published matrix. |
| `profiles` | Object keyed by the required languages `javascript`, `python`, `go`, `dotnet` and `java`. |
| `id` | Stable, unique language-profile identifier, independent of catalogue entries. |
| `status` | `disabled` or `enabled`; evidence records use `pending`, `failed` or `passed`. |
| `wasmtimeVersion` | Exact trusted engine version. |
| `wasiVersion` | Exact WASI interface release qualified for this profile, or `none` when the final component imports no WASI. |
| `toolchainVersion` | Exact release of the chosen trusted language toolchain. Its identity is fixed by the profile id and qualification evidence. |
| `packageCatalogueVersion` | Exact immutable package/version catalogue revision; no base-catalog dependency is introduced here. |
| `allowedInterfaces` | Explicit, unique list of fully qualified WIT interface identifiers. |
| `testedExamples` | Unique, non-empty example identifiers for reviewed workloads; naming a compatibility sample does not establish qualification. At least one is required for enablement. |
| `diagnostics` | Unique stable codes covering every unsupported feature below. All six are mandatory per profile. |
| `eolPolicy` | Published support end and migration/retirement policy; an unqualified seed has no support window. |
| `evidence` | Qualification records plus optional, separate scoped allowance; Python has only a compatibility allowance. |
| `compatibility` | Evidence of expected results and real dependency behavior for representative workloads. |
| `adversarial` | Host-interface fuzz/adversarial evidence under the declared capability boundary. |
| `leakage` | Fresh-instance, cross-invocation and cross-tenant leakage evidence. |
| `crashRecovery` | Worker-crash recovery exercise with the expected invocation/checkpoint outcome. |
| `artifactId` | Non-empty immutable evidence artifact reference, never credentials or a secret value. |
| `digest` | Evidence artifact digest: `sha256:` followed by exactly 64 lowercase hexadecimal characters. |

The `allowedInterfaces` list caps grantable capabilities; membership never grants
authority by itself. Each entry must resolve at its exact package version in
[worker/wit/host.wit](../../worker/wit/host.wit), parsed with wit-parser. For
example, `falcone:host/storage@0.2.0` names an interface, not a grant. Wildcards,
unknown interfaces and version substitutions are rejected. Empty seed lists
grant no capabilities. Future consumers must still intersect this ceiling with
verified invocation grants and enforce scope, limits and cancellation.

## Diagnostics

| Code | Trigger and outcome |
| --- | --- |
| `WASM-NATIVE-LIBRARY` | A dependency requires a native library, extension, binary or tenant-supplied precompiled artifact. Reject qualification; port to supported Wasm packages. |
| `WASM-GPU` | A workload requires GPU/device access outside the declared WIT host. Reject qualification. |
| `WASM-PROCESS-SPAWN` | A workload or package requires subprocess creation or an OS shell. Reject qualification. |
| `WASM-INSTALL-HOOK` | A dependency requires an install hook, build script, Dockerfile or tenant-controlled installer execution. Reject qualification. |
| `WASM-PACKAGE-NOT-IN-CATALOGUE` | A dependency, or a dependency version, is not in the pinned package-catalogue revision. Reject qualification and the build; nothing is installed. |
| `WASM-UNSUPPORTED-API` | Anything else the profile does not support: a module outside its allow-list (`node:fs`, `node:net`), an API beyond the allowed subset (`node:crypto` beyond Web Crypto, `process.env`), dynamic code loading (`eval`, `new Function`, non-literal `require`/`import`), a relative import that does not resolve inside the source tree, or a documented toolchain limit. Reject qualification. |

Every diagnostic names the construct and its source location, never tenant data.
No diagnostic implies a native fallback. Diagnostics may name OCI as an explicit
alternative, but must never select it or switch modes. OCI requires separate
authorization and an explicitly deployed revision under
[ADR 0010](../adr/0010-oci-execution-mode-and-base-catalog.md). Unsupported Wasm
workloads remain blocked; tenant native code is never loaded or executed by the
Wasm worker. Guests reach the platform only through the versioned WIT capability
host, with allow-listed HTTP and secrets held in the host binding layer.

## Enablement evidence

Enablement is R3: a second reviewer plus explicit operator approval are required.
A hello-world demo alone never qualifies a profile for untrusted production use.
JavaScript qualification covers the legacy handler/envelope and real dependencies;
Python covers representative analysis dependencies; Go covers its chosen
Wasm/WASI toolchain and required host interfaces, as specified by design §6.

An enabled profile must have non-empty tested examples and all four evidence
kinds. Every record must have a `passed` result, an artifact reference and a valid
digest. A missing record, `pending` or `failed` result, empty reference or invalid
digest blocks enablement. Evidence must cover the exact published versions,
examples and capability ceiling. Changing those inputs requires fresh evidence
and review before publishing an enabled revision. Lifecycle policy must publish
the support end and a migration window before retirement; a security issue may
require immediate disablement and requalification.

The schema validates evidence references and result shape; it cannot authenticate
artifacts or replace reviewers. Artifact verification, the runtime enablement
gate and real qualification belong to later WAS-03 tasks. Fixtures marked
`fixture-only` are synthetic test data, never qualification evidence or approval.
JSON Schema uses draft 2020-12 and local references only; tests perform no network,
cluster, credential or secret access. Markdown checks prove token coverage;
human review must assess the policy and prose.

## Seeded profiles

| Language | Stable id | Owner state |
| --- | --- | --- |
| JavaScript | `javascript-wasi-v1` | Disabled; tested examples are named, but no evidence is recorded. |
| Python | `python-wasi-v1` | Disabled; pinned January allowance, json-transform compatibility only; no qualification. |
| Go | `go-wasi-v1` | Disabled; named source fixtures, no runtime evidence. |
| .NET | `dotnet-wasi-v1` | Disabled; non-production preview build allowance only (revision 11), nothing is qualified. |
| Java | `java-wasi-v1` | Disabled; non-production build allowance only (revision 10), nothing is qualified. OCI mode is the explicit alternative, never a fallback. |

Every committed profile is disabled. Python records only the non-production compatibility allowance below; it has no qualification evidence. Its capability ceiling and toolchain are proposed compatibility inputs, not qualified support. Go records
TinyGo `0.44.0`, Go `1.26.11`, wasm-tools `1.258.3` and WASI `0.2.0`;
its Falcone capability ceiling and named source fixtures remain unverified.
See [Go qualification](../qualification/profiles/go.md). JavaScript
records the operator-approved jco toolchain version `1.41.0`, `wasiVersion` `none`
(the final component may import only `falcone:host/*@0.2.0`), the eight
`falcone:host` imports of the `function` world as its capability ceiling, and its
tested examples; its package catalogue stays unqualified, so no third-party package
is accepted. Recording these pins does not qualify JavaScript.
See [the JavaScript qualification](../qualification/profiles/javascript.md).
No profile is enabled. The recorded administrator allowance is not runtime or
security qualification. Publication is merge-only; after a consumer pins a
revision, rollback publishes a new owner revision and retains old evidence.

### WIT 0.2.0 encoding requirement

`allowedInterfaces` resolve only to the eight imports of `falcone:host@0.2.0`.
Every guest also exports `falcone:host/handler@0.2.0`. Canonical strings are
UTF-8 only: supported toolchains emit UTF-8, and qualification must preserve
that encoding. UTF-16 and compact Latin-1 (`latin1+utf16`) lift/lower options
are rejected before instantiation. Guest result and handler-error payload
ceilings count UTF-8 bytes and use the configured guest-to-host limit.
This version break does not enable any language profile.


### Go toolchain archive pins

The optional `toolchainPins` object records `tinygo`, `go`, and `wasm_tools`.
Each pin has `name`, `version`, `source`, `archive` and `sha256`; the schema
requires the exact operator-approved values. The manifest and `go_versions.toml`
are checked against these pins. `allowedInterfaces` remains Falcone-only.
Go's separate host WASI ceiling is random/random, cli/stdout, io/streams and io/error
at 0.2.0. Random is OS CSPRNG-backed and traps above 65,536 requested bytes or above the
configured `host_to_guest_bytes`, whichever is lower.
Stdout buffers accepted bytes, capped at 65,536 per invocation and at
`guest_to_host_bytes` per write, and hands them once, when the invocation ends, to its
existing log record through the supervised host-call path; the record redacts the whole
text before cutting it into lines of at most 4,096 characters; stdout the record does
not keep in full sets the truncation flag; it keeps an invocation-local count; check-write reports remaining space. No stdout bytes leave
the host through a file, socket or new logging pipeline. No other WASI is linked.

### Java Wasm re-evaluation

Java has no qualifying WASI component toolchain (operator assessment, 2026-11-19).
TeaVM 0.16.0 emits browser-oriented Wasm GC modules; GraalVM Web Image targets
browsers; GraalWasm and Chicory execute Wasm on the JVM.
The Java compatibility diagnostic is `WASM-UNSUPPORTED-API`: no WASI component
toolchain qualifies; OCI mode is the explicit alternative, never a fallback.
OCI requires separate superadmin authorization and explicit deployment under ADR 0010.

A Java Wasm profile may be proposed only when a toolchain emits a component
that imports nothing but `falcone:host/*@0.2.0`. The operator must pin that
toolchain, and it must pass the same qualification and enablement evidence
requirements as the other profiles. Java remains disabled until then.
.NET remains disabled pending its separate preview componentize-dotnet qualification.

### .NET preview toolchain pins

The .NET `toolchainPins` variant contains `dotnet`, `componentize`, `wit_bindgen`,
`ilcompiler`, `ilcompiler_runtime` and `wasi_sdk`. Each pin records `name`, `version`,
`source` and `archive`, with `sha512` for the Microsoft SDK and `sha256` for the other
artifacts. The schema fixes every field to the operator decision for #317.
The catalogue version is `2026.11.19`; no other NuGet package is qualified.
See [the .NET qualification procedure](../qualification/profiles/dotnet.md).


### January Python non-production allowance (revision 7)

`januaryAlphaAllowance` under Python `evidence` records `decision`
`administrator-2026-12-18-issue-503`. It is not any of the four qualification
records and cannot satisfy general enablement. `scope` is `non-production`,
`windowStart` is 2026-12-23 and `windowEndExclusive` is 2027-02-01.
The administrator decision of 20 December 2026 (#519) advances only the start
to permit the 28–30 December staging rehearsal. The schema-fixed `decision`
remains the original 18 December decision; all pins and readiness are unchanged.

`securityQualified` and `sourceBuilds` are false. `profile` is python-wasi-v1,
`componentizePy` is 0.25.1, and embedded `cpython` is 3.14.0. `entryPoint` is
falcone:host/handler@0.2.0#handle; `imports` exactly match the published
`allowedInterfaces`. No extra WASI imports are approved by this allowance.

`readiness` is pinned in revision 5 after reviewed guest execution. The complete `compiler` record is: `image` is the
retrievable complete compiler repository@sha256 digest, `baseImage` is the
separate official digest-pinned base, `architecture` is linux/amd64,
`recipeCommit` is the full recipe Git commit, `requirementsDigest` pins the
hash-locked dependency file, and `componentDigest` / `componentSize` record the
measured sample's exact SHA-256 and positive byte count. `evidenceKind` must be
non-production-compatibility-only. The complete image digest must differ from
the base digest. These are measurements, never invented zeroes or fixture pins.
See the [compiler proposal and publication prerequisites](../../worker/qualification/python/README.md).

Consumer eligibility is a separate, conjunctive gate: exact owner revision and
bytes, valid Python allowance, installationScope explicitly non-production,
alphaOptIn true, current UTC date in the allowance window, exact profile,
toolchain and Wasmtime versions, and actual verified complete compiler and
measured component pins matching the request. Missing allowance, alpha-off,
production, absent/unknown scope, expired window, mismatched digest/size,
wrong profile/version or base-only compiler pin refuses. Installation scope and
opt-in come from trusted installation configuration and the date from the
platform clock; invocation fields cannot override them. General disabled
status without this allowance always refuses. Consumers must retrieve and
verify the artifacts and exact imports/export; schema shape alone cannot prove
live readiness. The positive Rust reference fixture is test-only. Source builds
stay disabled even when precompiled component compatibility is eligible.

Before publication, pool draft **6dc62901** must amend its general-enabled-only
gate to allow this explicit scoped conjunction as a separate non-production
branch, preserving its general qualification gate. Falcone run **bad556c0**
remains blocked on real pins. This is a required finding for gntik-ai/falcone
and the pool consumer, not an implemented cross-repository gate. #2184 can
supply its fail-closed importer separately; import the merged owner pin and
pass real scoped preflight before #2167. No cross-repository writes occur here.

After merge/publication record the merged owner PR/commit, matrix and evidence
byte digests, complete compiler digest, toolchain versions and measured sample
digest/size. Verify exact-byte Falcone import and real scoped preflight. Keep
non-production/no-security-qualification notices. Second review and explicit
administrator approval remain required for R3 and image publication/staging
installation stays with the administrator or authorized platform process.
Rollback uses a new owner revision disabling allowance eligibility or the
installation alpha switch; retain old evidence and immutable revision pins,
move-back and the separate production qualification gate (#189/#53).

Issue #510 retrieved the published complete compiler by digest in a restricted
labelled build pod. The approved stub-WASI build and handler-only wac wrapper
match the unchanged import/export allowance. Two compositions are byte-identical;
the Python rebuild itself is not claimed reproducible. The reviewed engine test
grants all eight function-world imports and returns the expected json-transform
output. Revision 5 records the exact measured wrapped digest and positive size.
The administrator accepted their publisher comparison/recipe statement after
archive download returned HTTP 407, and approved retaining measured binaries and
reproduction commands without a durable binary publication in #510. #505 publishes
the component it proves. These provenance limits remain explicit in the
[delivery evidence](../../worker/qualification/python/README.md#revision-5-reviewed-sample-execution).
Pod smoke is skipped: worker 0.2.0 requires a dispatcher token since #508;
#505 owns the cluster proof. This skip is never passing evidence. All evidence
is compatibility-only; disabled/general qualification gates and the January
window are unchanged. Review and administrator approval remain required.

### Revision 6 review record (#519, R3)

The 20 December 2026 administrator decision advances the start to
2026-12-28T00:00:00Z; the exclusive end remains 2027-02-01T00:00:00Z.
Against revision 5, the only owner fields changed are `matrixVersion` and
`profiles.python.evidence.januaryAlphaAllowance.windowStart`. The schema's
`$id`, title and fixed start change; its original decision field stays fixed.
The compiler record, measured sample, imports, examples and all gates stay unchanged.

SHA-256 of both owner JSON and embedded mirror:
`d5a9aeff5f7107458bd81316f17b226223bdd2aa2501b0cedd014330d7984c95`.
Schema SHA-256:
`0e124429894e4238de77f0d93ea08954049eabc64441076f3a1ca441375bcaa7`.

Window readers found: the schema fixes both boundaries;
`worker/tests/language_profile_matrix.rs` reads both in
`allowance_window_contains`, used by `scoped_alpha_eligible` and boundary fixtures.
The owner JSON and mirror store the fields; this document and the Python README
explain the window. `deploy/alpha/render.py` verifies the matrix revision, hash and allowance gates,
but leaves date enforcement to Falcone. No `worker/src` code reads the Python window:
`worker/src/adapters/mod.rs` reads only the JavaScript profile from the mirror.
No worker release, rebuild, pod or image publication is required.

Changed files for the publication review:

- `deploy/alpha/allowance-pin.json`
- `deploy/alpha/render.py`
- `deploy/alpha/README.md`
- `worker/qualification/python/test_sample.py`
- `docs/contracts/language-profile-matrix.json`
- `docs/contracts/language-profile-matrix.schema.json`
- `docs/contracts/language-profile-matrix.md`
- `docs/qualification/profiles/go.md`
- `docs/qualification/profiles/javascript.md`
- `worker/src/adapters/language-profile-matrix.json`
- `worker/tests/language_profile_matrix.rs`
- `worker/tests/profile_javascript.rs`
- `worker/qualification/profiles/go/manifest.toml`
- `worker/qualification/profiles/javascript/manifest.toml`
- `worker/qualification/python/README.md`
- `worker/qualification/python/evidence/verification.json`

The R3 second review and explicit administrator approval remain pending; this
checkout does not merge or publish. Record merged PR/commit and rerun owner tests
on main after approval. Falcone must separately refresh its immutable owner copy
and use its trusted clock against that copy's start before the December rehearsal.
Until then its preflight is expected to refuse before January 1. Window eligibility
and pin readiness are independent. No Falcone or chart files are changed here.


### Revision 7 review record (#521, R3)

The administrator's 23 December 2026 decision opens the Python non-production
alpha window immediately, at 2026-12-23T00:00:00Z instead of 2026-12-28T00:00:00Z.
The exclusive end remains 2027-02-01T00:00:00Z. Against revision 6 at
`d7ced5210902eea6ceb76faa2b6eebbceda5c248`, only `matrixVersion` and
`profiles.python.evidence.januaryAlphaAllowance.windowStart` change in the owner
record. The original decision field and key name remain unchanged. Python stays
disabled in general; all gates, readiness, compiler pins, digest, size and imports
are unchanged. The schema advances its `$id`, title and fixed window start.

Owner and byte-identical mirror SHA-256:
`3a622e359be6587199ade28738c67b5aa62ee930073513f24b743348fb536ed6`.
Schema SHA-256:
`b73c4dfae682d1d520b3670b3151eee438ccd855212b87b6d0e892fc6145e569`.

Window readers and related consumers:

- `docs/contracts/language-profile-matrix.schema.json` fixes both boundaries.
- `worker/tests/language_profile_matrix.rs`: `allowance_window_contains` reads
  both boundaries for `scoped_alpha_eligible` and boundary tests.
- `worker/qualification/python/test_sample.py` checks the recorded boundaries
  and reconstructs revision 6 to verify that only the two allowed fields changed.
- `deploy/alpha/render.py` checks revision, owner hash and allowance gates;
  date enforcement remains Falcone's responsibility, using its trusted clock.
- `worker/qualification/python/check_sample.py`,
  `worker/tests/profile_python_runtime.rs` and `deploy/alpha/install_test.py`
  read other allowance fields, without reading or enforcing its window.
- No code in `worker/src` reads the Python window. `adapters/mod.rs` reads
  only the JavaScript profile from the embedded mirror and is unchanged.
- The owner JSON and mirror store the window; this document, the Python README
  and the alpha README describe it.

The changed-file inventory for revision 7 is the same sixteen paths listed in
revision 6's publication review above. This record supplies the decision,
window-reader inventory and artifact hashes for the platform-published pull
request. The R3 second review and merge remain with the platform/operator.
No cluster test, image, rebuild, worker release, Falcone or chart write is needed.
After merge, the publication review must record the actual merge commit and
verify these three hashes on main before the administrator requests the separate
Falcone revision 7 import. This checkout does not claim post-merge verification.
Rollback publishes revision 8 with the administrator's chosen start, or disables
the alpha switch; no revision number is reused.

### Revision 8: JavaScript and TypeScript build allowance (#524, R3)

The administrator's 24 December 2026 decision approves a beta, non-production only,
for falcone-staging, finished by 31 December: the builder image `falcone-function-builder`
also builds JavaScript and TypeScript Functions. General source builds and production
stay off. Against revision 7 at `2b760b3`, the only owner changes are `matrixVersion` and a
new `javascriptBuildAllowance` under JavaScript `evidence`; Python's allowance, every
qualification field and the JavaScript `status` (`disabled`) are unchanged. The schema
advances its `$id` and title and adds the `javascriptBuildAllowance` definition and a rule
that fixes the profile identity, status and interfaces whenever it is present.

`javascriptBuildAllowance` is of the same kind as Python's `januaryAlphaAllowance` and is
likewise not one of the four qualification records. `decision` is
`administrator-2026-12-24-issue-524`, `scope` is `non-production`, and the window is the
Python window (`windowStart` 2026-12-23, `windowEndExclusive` 2027-02-01).
`securityQualified` and `sourceBuilds` are false. `profile` is `javascript-wasi-v1`;
`languages` are `javascript` and `typescript`; `engine` is `StarlingMonkey`.
`entryPoint` is `falcone:host/handler@0.2.0#handle` and `imports` equal the published
`allowedInterfaces`: no WASI import is approved. The builder runs `jco componentize` with
`--disable all`. Only if that raw component still declares a `wasi:` import does it then run
`wasi-virt` with its default encapsulation and no `--allow-*` option; the pinned revision has
no `--deny-all` flag. In both cases the final component must then pass the same check as for
Python: its imports are exactly this list and its only export is the handler.

The matrix is built into the builder image, so it cannot hold that image's own digest. By
the administrator's correction of issue #524's acceptance criterion 5, the JavaScript
compiler identity is the **toolchain**, and it **replaces the compiler image digest of that
criterion**. The builder image's own digest is pinned and recorded by Falcone, not here.

`readiness` is `pinned` and `compiler` is a record with:

- `kind`: `toolchain`.
- `tools`: exactly the pins of `worker/qualification/javascript/versions.toml`: `jco`,
  `componentizeJs`, `node` and `esbuild` each with `version` and `sha256`, and `wasiVirt`
  with `version`, `rev` and the `sha256` of that revision's source archive (built with
  `--locked`). esbuild only removes TypeScript types: **it does not type-check**, so a type
  error is not a build failure. `libatomic` has the `version` and `sha256` of the one shared
  library Node.js needs and the base image lacks; it is copied from the digest-pinned Rust
  stage, and only Node.js processes load it.
- `baseImage`: the digest-pinned base of the builder image, and `architecture` `linux/amd64`.
- `recipeDigest`: SHA-256 of the `sha256sum` listing (one `<hex>  <path>` line per file) of
  the files in `RECIPE` of `worker/function-builder/toolchain.py`: the Dockerfile, the two
  tool installers, that script, the JavaScript builder and source check, the npm manifest and
  lock file, the adapter wrapper and `host.wit`. The shared `builder.py` and
  `component_metadata.py` are not in the list.
- `digest`: SHA-256 of the canonical JSON (sorted keys, no whitespace) of the record without
  `digest`.

The image build runs `toolchain.py`, which fails if any field differs from `versions.toml`,
the Dockerfile or the recipe files; `worker/tests/language_profile_matrix.rs` checks the same.
The build record of every JavaScript or TypeScript build carries this record as `compiler`.
A change to a pinned tool, the base image or a recipe file needs a new owner revision.

Both owner copies (`docs/contracts/language-profile-matrix.json` and
`worker/src/adapters/language-profile-matrix.json`) are byte-identical. Nothing in Falcone
or the charts uses the allowance yet. Rollback is a revert of this revision and use of the
previous builder image digest.

Owner and byte-identical mirror SHA-256:
`5c82b8de2a3fd294a4b201ce827f8ba5104cdeaad4c5f023e71c08387f417b6e`.
Schema SHA-256:
`f4ffdd4e1edd3b47f548e3448860f8515cb8b5a9ce68657e38bc2dbe1efdb31e`.
Readers of the matrix revision were updated together: `deploy/alpha/render.py` and its pin,
`worker/tests/language_profile_matrix.rs`, `worker/tests/profile_javascript.rs`, the
JavaScript qualification manifest and `worker/qualification/python/test_sample.py`, which
now proves that removing the JavaScript allowance and restoring the revision gives exactly
the revision 7 bytes.

### Go non-production build allowance (revision 9, issue #531)

`goBuildAllowance` records `decision` `administrator-2026-12-25`, `scope` non-production,
`windowStart` 2026-12-23 and `windowEndExclusive` 2027-02-01. `profile` is go-wasi-v1,
`languages` is [go], `engine` is TinyGo, `readiness` is pinned, and `entryPoint` is
falcone:host/handler@0.2.0#handle. `sourceBuilds` and `securityQualified` remain false;
Go's `status` remains disabled. This is build compatibility permission, not qualification.
`imports` permits the eight explicit Falcone interfaces plus wasi:random/random@0.2.0.
The Go qualification profile's allowedInterfaces and other qualification fields are unchanged.

The `compiler` is a `kind` toolchain record: `tools` has `tinygo`, `go`, `wasm_tools`
with `version` and `sha256` exactly from worker/src/qualification/go_versions.toml, plus
`binaryen` with version 132.0.0 and `integrity` from the existing JavaScript npm lock file.
`baseImage`, `architecture`, `recipeDigest` and `digest` follow the JavaScript compiler identity convention.
Go's image-build check validates exactly these pins and recipe bytes, including the trusted
TinyGo logging hooks, the separately digest-checked proxy archive transport and its
byte-for-byte comparison with the qualification archive's bin/go, and the reusable
synthetic system-interface stand-ins merged into Go's core module. The approved recipe
uses neither compose nor wasi-virt and the builder refuses output unless exactly one core
memory is defined. All eleven Go engine cases pass with the unchanged worker; see
worker/function-builder/evidence/issue-531.json. `readiness: pinned` asserts identity only,
not security qualification. It claims no measured image digest. Before revision 16, dates are unusable in this
beta: there is no real clock. Builds are offline, standard-library only, with the existing compat_go refusal codes.

Against immutable revision 8, only matrixVersion, Go's new allowance, JavaScript compiler
recipeDigest and its enclosing digest change. Python's entry is unchanged. The revision test
restores exactly those fields and compares the revision-8 hash. The shared Dockerfile is why
JavaScript needs those two new digest values; its tools, window, limits and status do not change.
Rollback publishes a new, higher owner revision without goBuildAllowance; old revisions remain
immutable. Deployment remains separately pinned in falcone-charts.

### Java non-production build allowance (revision 10, issue #532)

`javaBuildAllowance` records `decision` `administrator-2026-12-25`, `scope` non-production,
`windowStart` 2026-12-23 and `windowEndExclusive` 2027-02-01. `profile` is java-wasi-v1 and
`javascriptProfile` is javascript-wasi-v1: a Java build is compiled to a JavaScript module and then
takes that profile's steps. `languages` is [java], `engine` is TeaVM, `entryPoint` is
falcone:host/handler@0.2.0#handle and `imports` are the eight Falcone interfaces.
`sourceBuilds` and `securityQualified` remain false and Java's `status` remains disabled.

The `compiler` is a `kind` toolchain record. `tools` has the JDK and the seven TeaVM jars from
worker/function-builder/java_versions.toml and the JavaScript tools from
worker/qualification/javascript/versions.toml, each with `version` and `sha256`; `baseImage`,
`architecture`, `recipeDigest` and `digest` follow the JavaScript identity convention. The image
build refuses a record that differs from what it builds.

The Java record's fields are `jdk`, `teavm_classlib`, `teavm_cli`, `teavm_interop`, `teavm_jso`, `teavm_jso_apis`, `teavm_jso_impl`, `teavm_platform`.

Against revision 9, only matrixVersion, Java's entry, and the JavaScript and Go recipeDigest and
compiler digest change (the shared Dockerfile and builder grew). Owner and mirror SHA-256:
`ac26f3c9463966bb7d6072c6870287c342fd73319de538195ebbd427491dfcea`. Schema SHA-256:
`51dbee218b5dc258a83ba9428203e569e846367499171f8c40655e415d5cd923`. Rollback publishes a new,
higher revision without javaBuildAllowance; old revisions remain immutable.

### .NET non-production build allowance (revision 11, issue #533)

Revision 11 adds `dotnetBuildAllowance` to `dotnet-wasi-v1`, decision
`administrator-2026-12-25`. It has the same beta window (2026-12-23 through 2027-01-31 UTC),
non-production scope, disabled status, and false `securityQualified` and `sourceBuilds` as the
other beta build allowances. It is not security qualification or production enablement.
The compiler identity pins the preview SDK, NativeAOT/Componentize packages, ILLink, WASI SDK,
wasm-tools, Binaryen and the shared build recipe. The shared Dockerfile changes also recalculate
the JavaScript, Go and Java recipe digests; their allowances otherwise remain unchanged.
The component import allowance is the eight host interfaces plus `wasi:random/random@0.2.0`.
See the [builder README](../../worker/function-builder/README.md) for source restrictions,
fixed time (until revision 16), unavailable waiting, the generated log sink and the 500,000,000-fuel manifest.
Rollback is another higher revision, never reuse of an old matrix version.

The builder-only pin keys `ilcompiler_wasi` and `illink` add the WASI NativeAOT runtime
and ILLink tasks respectively; the historical qualification `toolchainPins` remain unchanged.

### Plain settings in every builder (revision 12, issue #548)

The JavaScript/TypeScript, Go, Java and .NET builders accept request.json `environment` under the
Python rules; the [builder README](../../worker/function-builder/README.md) states them. No
allowance, import, pin or status changes. Against revision 11, only matrixVersion and the
JavaScript, Go, Java and .NET `recipeDigest` and compiler `digest` change, because their recipe
files changed. Python's entry is unchanged. Owner and mirror SHA-256:
`07d4a9e5143e20ffc43532ba42eec949cc5d321efd16ee122d1d2b128d9079d9`. Rollback is the previous builder image; a matrix rollback publishes a new, higher revision.

### RC 1 plain setting rules (revision 14, issue #555)

The builders accept the setting names and sizes that Falcone accepts; the
[builder README](../../worker/function-builder/README.md) states the rules. Against revision 13,
only matrixVersion and the JavaScript, Go, Java and .NET `recipeDigest` and compiler `digest`
change, because their recipe files changed. No allowance, import, pin or status changes, and the
schema keeps requiring revision 13's helper import lists. Owner and mirror SHA-256:
`32e22f2aa88226ee95c7484991b0a58a4490b9c25971884853fa5af3819e2c6e`. A new builder release and pin approval remain separate
steps. Rollback is a revert before that release; a later matrix rollback publishes a higher revision.

### RC 1 source HTTP helper (revision 13, issue #549)

Revision 13 retains every profile's existing adapter imports and status. Python's
`januaryAlphaAllowance` and JavaScript's `javascriptBuildAllowance` additionally
record `sourceImports` (cancellation and logging) and `httpHelperImports` (HTTP only)
for helper users. Only helper users select the corresponding generated world and
exact combined import list. Plain sources retain host.wit and the original
`imports` allowance, including its existing HTTP import. Static analysis finds a
free JavaScript `falcone` reference (including `globalThis.falcone`) or a Python
`falcone` import. The HTTP helper does not grant a destination; admission's
verified revision grants remain authoritative. No profile is enabled or newly
security-qualified by this revision. Shared builder changes refresh the existing
JavaScript, Go, Java and .NET compiler recipe digests without changing their
pins, import allowances or runtime behavior. The WIT host-call declaration
remains 30000 ms; the worker narrows HTTP calls to 10000 ms and the attempt deadline.

Revision 13 narrows only helper users' source worlds. Plain sources and other
languages retain their existing worlds and build behavior. Cancellation is a
transitive import of logging and HTTP. The generated world test resolves both
variants against their exact import lists. Qualification with real worker and
builder images and recording their digests remains a deployment condition;
generated-world tests alone do not establish it.

### RC 1 source secrets (revision 15, issue #550)

Revision 14 belongs to issue #555 and is not reused; revision 15 keeps its plain setting
rules and builds on it. Python's `januaryAlphaAllowance` and
JavaScript's `javascriptBuildAllowance` additionally record `secretsHelperImports`
(`falcone:host/secrets` only), and the two profiles' `allowedInterfaces` list that interface.
A source that uses the secret helper is built against `sourceImports` plus
`secretsHelperImports`, and plus `httpHelperImports` when it also uses the HTTP helper. Every
other source keeps its revision 14 world and imports, and `imports` is unchanged. The
interface is declared in [worker/wit/secrets.wit](../../worker/wit/secrets.wit), so `host.wit`
keeps its bytes and world `function` its eight imports. Because a component that reads secrets
also spends host calls on them, its generated `max_host_calls` grows by 16.

No profile is enabled or newly security-qualified. The Dockerfile, builders and recipe list
changed, so the JavaScript, Go, Java and .NET `recipeDigest` and compiler `digest` change with
them; their pins do not. Rollback publishes a new, higher revision; no number is reused.
Owner and mirror SHA-256:
`7da86c7c29767ef6b343b2efd1fcb657556224a62dada6ad2376515c38820e44`. Schema SHA-256:
`7f312f17a8173b1177dad5a51644cf8cff49e938a440eb0596aba804eb9b37c8`.

### RC 1 current time (revision 16, issue #562)

Revision 16 adds one interface, `falcone:host/clock@0.2.0`, to the `allowedInterfaces` of all
five profiles and to the `imports` of each build allowance, and to `sourceImports` for Python
and JavaScript. It replaces the earlier no-real-clock rules for components built from this
revision on; components built earlier keep their imports and behaviour. The interface is
declared in [worker/wit/clock.wit](../../worker/wit/clock.wit), so `host.wit` keeps its bytes and
world `function` its eight imports. WASI clocks remain refused.

`now(utc)` is the worker's UTC time in milliseconds since 1970, and the local time zone of a
Function is UTC. `now(steady)` never goes back. Both have a resolution of 1 ms: enough for
timestamps and durations, and too coarse to serve as a precise timer for timing side channels
between workloads. Each read is one host call under the invocation's existing host-call budget
and deadline. No time is taken into a component while it is built or initialised in advance.
Nothing waits: sleeping and timers behave as before. The
[builder README](../../worker/function-builder/README.md#current-time-rc-1-issue-562) lists the
calls each language supplies.

No profile is enabled or newly security-qualified, and the non-production gates are unchanged.
The builders and recipe lists changed, so the JavaScript, Go, Java and .NET `recipeDigest` and
compiler `digest` change; their pins do not. A source build's manifest `maxHostCalls` rises from
201 to 1024 (plus the helpers' share) where it was lower, to leave room for clock reads. A
component takes effect after a new build and deployment; the previous worker refuses it. A
matrix rollback publishes a new, higher revision. Owner and mirror SHA-256:
`e78a50a81c4b22b409d0145c4e34bc1897f4a18255a6248ea0a8b55bc6f672cd`. Schema SHA-256:
`aacfc569a7db8c9b640e5d79cd489dad2ba969b49526460e822094f9e823fedd`.

### RC 1 Python size headroom (revision 17, issue #564)

Python builds strip unused `name` and `component-name` debug sections after composition,
before size enforcement and digest calculation. A strip failure returns BUILD_FAILED.
Qualification requires the Python clock probe to leave at least 256 KiB free.
The limit remains 18 MiB and imports remain those of revision 16. Shared builder bytes
refresh only the Go, Java and .NET recipeDigest and compiler digest fields; all other
profile fields and pins remain unchanged. No new runtime qualification is claimed.
Administrator approval of revision 17 and updated matrix_version and matrix_sha256 in
`deploy/alpha/allowance-pin.json` are required before deployment.
Owner and mirror SHA-256:
`b7c136d0df21b59244cb8a2f4d7328490e6850925dbf7950dbfbcfedc3f726d3`. Schema SHA-256:
`3266af9040d84319aba5790400cbdde422dca7c9bd740903e5477286a67385bd`.

### RC 1 Go, Java and .NET HTTP and secrets (revision 18, issue #566)

Revision 18 adds `sourceImports`, `httpHelperImports` and `secretsHelperImports` to
these three disabled non-production build allowances. Plain sources keep the exact
revision-17 `imports` lists. Helper sources use the narrow source list plus only
the helpers they reference: logging, cancellation and clock, with WASI randomness
for Go/.NET; HTTP and secrets are conditional. Each profile's `allowedInterfaces`
adds secrets. Java decides usage from the tenant Java source, before adding its
trusted bridge, and reuses the JavaScript helper. All four shared compiler recipe
identities are refreshed. Neither source-build eligibility nor qualification is
enabled. The matrix and worker mirror remain byte-identical; historical revisions
remain valid. [Builder documentation](../../worker/function-builder/README.md#go-java-and-net-capabilities-rc-1-issue-566)
records the API, budgets, qualification and approval-only staging deployment.

Owner and mirror SHA-256:
`0c05ee67279aee873c1ce1f58cfdb1c9089bf59c93ee42d2da4bcbe32433125c`. Schema SHA-256:
`6b8d568136aede13c41e219a953b3040f9f04eef0518b6125552f5638f10065f`.


### RC 2 long-term engine (revision 19, issue #572)

Revision 19 changes only `wasmtimeVersion`, to `48.0.12` for all five profiles.
Revision 18 is retained as an immutable fixture; its evidence is historical and
must not be read as qualification of the new engine. Existing builder tool pins,
imports, budgets, allowance windows and disabled/qualification status stay fixed.
The mirror, current revision and engine-negative fixtures are generated with
`python3 worker/scripts/generate-engine-migration.py`; use `--check` to verify.
The generator also refreshes WAS-01's exact dependency inventory and contract-file
hash inventories, without rewriting historical runtime results.

See [engine migration evidence](../qualification/rc2/engine-48.md) for the audit,
compatibility coverage, measurements and evidence the administrator must repeat.
Falcone must accept revision 19 before the worker and builder move to staging
together. This repository does not initiate or queue that deployment. Rollback
publishes revision-18 content under a higher revision; Falcone must accept it
before the older images return. Never reuse or lower a published revision number.
