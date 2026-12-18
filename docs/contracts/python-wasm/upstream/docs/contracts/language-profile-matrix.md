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
WASI version literal `none`. Revision `3` adds disabled .NET and Java profiles. Publish a new revision whenever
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
version is `49.0.5`, cross-checked against the workspace's exact dependency pin;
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
| `testedExamples` | Unique, non-empty example identifiers for representative qualified workloads; at least one is required for enablement. |
| `diagnostics` | Unique stable codes covering every unsupported feature below. All six are mandatory per profile. |
| `eolPolicy` | Published support end and migration/retirement policy; an unqualified seed has no support window. |
| `evidence` | Object containing qualification records, empty for these seeds. |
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

| Language | Stable id | Initial state |
| --- | --- | --- |
| JavaScript | `javascript-wasi-v1` | Disabled; tested examples are named, but no evidence is recorded. |
| Python | `python-wasi-v1` | Disabled; no evidence or tested examples. |
| Go | `go-wasi-v1` | Disabled; named source fixtures, no runtime evidence. |
| .NET | `dotnet-wasi-v1` | Disabled; pinned preview componentize-dotnet fixtures, no runtime evidence. |
| Java | `java-wasi-v1` | Disabled; no WASI component toolchain qualifies. OCI mode is the explicit alternative, never a fallback. |

Every committed profile is disabled and has an empty evidence object. The Python seed keeps an empty capability ceiling and unqualified versions. Go records
TinyGo `0.44.0`, Go `1.26.11`, wasm-tools `1.258.3` and WASI `0.2.0`;
its Falcone capability ceiling and named source fixtures remain unverified.
See [Go qualification](../qualification/profiles/go.md). JavaScript
records the operator-approved jco toolchain version `1.41.0`, `wasiVersion` `none`
(the final component may import only `falcone:host/*@0.2.0`), the eight
`falcone:host` imports of the `function` world as its capability ceiling, and its
tested examples; its package catalogue stays unqualified, so no third-party package
is accepted. Recording these pins does not qualify JavaScript.
See [the JavaScript qualification](../qualification/profiles/javascript.md).
No profile is enabled and no real evidence is produced by this contract change.
Publication is merge-only; rollback is a revert until a later consumer pins a
matrix revision.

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
