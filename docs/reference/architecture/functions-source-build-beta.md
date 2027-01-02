# Functions source build (beta, non-production)

Status: beta, `falcone-staging` only. The build confinement is **not security-qualified**; nothing here is a
production or security-qualification claim.

## Switches

| Variable | Meaning |
| --- | --- |
| `FUNCTIONS_SOURCE_BUILD=beta` | Off by default. Effective only with `FUNCTIONS_NATIVE_ALPHA=true` and `FUNCTIONS_INSTALLATION_SCOPE=non-production`. |
| `FUNCTIONS_SOURCE_BUILD_TESTERS` | A comma-separated list of user names, or a single `*` (surrounding spaces ignored) to allow every workspace writer. Missing or empty allows nobody. A `*` mixed with names or embedded in a name fails startup naming this setting. Others receive `403 SOURCE_BUILD_NOT_ALLOWED` and nothing is created. |
| `FUNCTIONS_BUILD_NAMESPACE` | Namespace of the build Jobs, ConfigMaps and Secrets. |
| `FUNCTIONS_BUILDER_IMAGE` | Builder image, pinned by digest. |
| `FUNCTIONS_BUILD_UPLOAD_URL_BASE` | In-cluster base URL the builder posts its result to. |
| `FUNCTIONS_BUILD_UPLOAD_HOST_IP` | Optional IPv4/IPv6 address. When set, the build pod gets one `hostAliases` entry mapping it to the host name of `FUNCTIONS_BUILD_UPLOAD_URL_BASE` (for build namespaces without DNS); the URL keeps its host name, so TLS still checks it. Any other value is refused as `BUILD_CONFIG_INVALID`. Unset to roll back. |
| `FUNCTIONS_BUILD_UPLOAD_CA_FILE` / `FUNCTIONS_BUILD_UPLOAD_CA_PEM` | CA the upload container trusts (optional). |

## Source-build access

Deploy, update and rollback require `workspace_owner`, `workspace_admin` or
`workspace_developer` and a verified binding to the target workspace in the same tenant.
The name list is an additional restriction; `*` removes only that restriction.
Inventory `canBuildFromSource` applies both checks. Viewers and tenant administrators
without a workspace writing role see role guidance in both console languages.
The identity still carries flat roles and workspace bindings: a developer of A with
view access to B counts as a writer in B when both bindings are present. This rule
is unchanged here; workspace-specific roles are outside this change.

All three switches above, `max_functions`, and global/per-workspace concurrent build
limits remain enforced. Builder result uploads still require the one-time build token;
`*` grants no upload-token bypass and no cross-tenant access through matching names.

Deploy this version to staging before the companion chart sets `*`. Before that chart
change, verify staging health and a named tester deployment. To restrict access again,
restore the name list. Before reverting this version, restore the name list first:
the previous version treats `*` as a literal user name and would allow nobody.

## Flow

1. `POST`/`PATCH /v1/functions/actions` with a `python:3.12`, `nodejs:18`, `nodejs:20`, `nodejs:22`, `typescript`, `go:1.26`, `java:21` or `dotnet:10` Function saves the source as before and queues a row
   in `function_builds`; the `202` carries `buildId`. A newer deploy supersedes an unfinished build (`SUPERSEDED`,
   its Job is deleted, its upload is refused). The last published revision keeps serving.
2. The runner (control plane, every 5 s and after each deploy) starts queued builds: at most 2 at once and 1 per
   workspace. Each build is one Job: init container `build`, then container `upload`. The source lives in a
   ConfigMap and the one-time token in a Secret, both owned by the Job; only `upload` mounts the token.
   The Job has no service-account token, runs non-root with a read-only root file system, drops all capabilities,
   uses the `RuntimeDefault` seccomp profile, has CPU, memory and storage limits, `activeDeadlineSeconds: 420` and
   `ttlSecondsAfterFinished: 600` as a safety net. An exceeded-quota 403 returns the build to queued for retry
   on subsequent ticks, for up to ten minutes from the first refusal, then fails with `BUILDER_BUSY`. Other 403
   responses fail with `BUILDER_UNAVAILABLE`.
3. `POST /v1/internal/function-builds/{buildId}/result` is authenticated only by the build's one-time token
   (compared in constant time, accepted once, expiring with the deadline). A repeat of an upload, even one that
   already succeeded, is refused with `401` because the token is spent. A user error is stored with code, message and line. On success the control plane
   fills scope, grants, budgets and configuration itself, runs the component checks for the selected profile (all Python checks remain enforced),
   activates the revision and selects the native engine in one transaction. Once either result is stored, the
   cleanup obligation deletes the Job and attempts explicit deletion of its ConfigMap and Secret.
   Owner references also remove both dependent objects, so denied explicit deletion of them does not hold capacity.
   Job deletion requires delete permission in the build namespace; `cleanup_pending` holds capacity until
   the cluster confirms that the Job is gone.
4. A Job that disappears or ends without a result becomes `failed` with `BUILDER_LOST`. The runner decides from the
   database and the cluster only, so a control-plane restart loses nothing.
5. `GET /v1/functions/actions/{actionId}/builds` (last 20) and `.../builds/{buildId}` are visible to whoever may
   read the Function.

## Native eligibility

The operator allow list stays valid. In this mode a Function whose active revision came from a succeeded build is
eligible without being listed. Everything else is refused as before.

## Rollback

Set `FUNCTIONS_SOURCE_BUILD` off. Built revisions stay stored.

These routes are served but deliberately not part of the published, frozen functions contract.

## Language policy

`apps/control-plane/function-builds/languages.mjs` is the server-side language table. It supplies runtime ids,
builder language, source filename, entry point, matrix profile and allowance, settings support and starter example.
The beta inventory response supplies these choices to the console. TypeScript uses the JavaScript profile;
it is transpiled without type checking. All six languages support plain settings when the installation builder supports them; their native
limits use the same validation and installation ceilings as Python. Their input files are `source.js` and
`source.ts`; Python continues using `source.py`. No npm packages are supported.

Go (`go:1.26`, input `source.go`) is one more table entry, with profile `go-wasi-v1` and the owner's
`goBuildAllowance` (same window and non-production scope). The entry point is always `Main`
(`func Main(params map[string]any) (any, error)`); another one is refused. Plain settings and the time and memory limits follow the rules above. One source file, standard library only; outside calls only through the helper below.
A refused import such as `net/http` fails the build with the builder's code and line.
Two component checks differ from JavaScript because the Go builder differs: its result carries no `language` or
`engine` claim and reports `typeChecked: true`, and a plain source's imports are any subset of the allowance
(JavaScript, Python and Java accept exactly their plain import list). A helper build has exactly a helper import list.
A published Go revision gets `maxHostCalls: 1024`, the builder's figure, because the runtime draws
`wasi:random` and each log line is a host call. Python, JavaScript and TypeScript receive 1024 host calls
for plain sources; the HTTP helper adds 20 and the secret helper 16. HTTP imports do not grant access to any host.

Java (`java:21`) and .NET (`dotnet:10`) use this same path. Java reads `Function.java` with fixed
`Function.main(Map<String, Object>)`; it supports a subset of Java 21 without Maven libraries.
.NET reads `Function.cs` with fixed `Function.Main(JsonObject)` using preview build tools and no NuGet
packages. Both allow one source file. The console offers examples
and displays builder failure codes, messages and source lines. Java uses 220,000,000 fuel, or 440,000,000
when its verified imports include one helper or both; .NET uses 500,000,000 fuel. The other fuel budgets stay
unchanged.

## HTTPS calls and secrets in the six languages

Python, JavaScript, TypeScript, Go, Java and .NET source builds can make HTTPS calls to the version's allowed
hosts ([Internet access](../../contracts/serverless/functions-api/internet-access.v1.8.md)) and read the
workspace secrets the version names ([Workspace secrets](functions-native-alpha.md#workspace-secrets)).
Prebuilt components have neither. In Go, Java and .NET a repeated response header keeps only its last value.

A builder older than matrix revision 18 cannot build Go, Java or .NET Functions that use a helper. The build
fails with one sentence (`HELPERS_NOT_SUPPORTED` for Go and .NET; `SYNTAX_ERROR` for Java, whose compiler
reports a missing class like a type error or a missing package) and the running version stays active.
The .NET language profile is exactly `dotnet@0.8.0-preview00011`. Its catalog base version is the pinned
SDK version `10.0.403`, since the frozen worker catalog contract requires a stable three-part version;
the base digest still authenticates the complete preview compiler record.

The revision 19 owner matrix is imported byte-for-byte at
`1c2bfb121f88f546e100cd5a5bfe654d1e0dc7ff` into `docs/contracts/language-profile-matrix.*`.
`language-profile-provenance.json` records its hashes and Git blobs. Reproduce the import with
`node scripts/import-language-profiles.mjs OWNER_CHECKOUT 1c2bfb121f88f546e100cd5a5bfe654d1e0dc7ff`.
The previous compiler records from revision 18 at `7714a6b4165906851058119b96972d2eea117f0c`
remain accepted with their own pinned provenance. Source builds must match either record exactly;
The manifest engineVersion selects the revision because both revisions have the same compiler digests; build.wasmtimeVersion must match it. See [Function builder compatibility](../../contracts/language-profile-compatibility.md)
for compiler matching, import forms and budgets. Java and .NET keep the same beta switch, source-build permission policy,
non-production scope and start date (2026-12-23 UTC) as Python, with no end date
(administrator decision, 1 January 2027); no production enablement occurs.

Existing Functions keep their stored runtime and backend selection until their owner redeploys.
Nothing migrates at startup or on reads. A failed redeployment leaves the previous published revision serving.
Deploy this compatibility change to staging before pinning the next builder, which must use exactly
the compiler records of the imported revision 19 commit. The present revision 18 builder remains accepted;
other compiler records are refused with `COMPILER_DIGEST_MISMATCH`, and inconsistent engine evidence
with `TOOLCHAIN_MISMATCH`. An administrator verifies six builds with the present builder,
calls and rollback of a previous version, then six builds after pinning the new builder.
The normal rollback pins the older worker and builder images while keeping this Falcone change.
Before reverting Falcone after the pin, return to the older images and replace every stored
48.0.12 version with an older version or a deployment from the older builder, as detailed below.

Time is UTC, each reading uses one of the 1024 calls, waiting (sleep, timers) does not work, and previously deployed Functions must be deployed again to get it.
The clock requires no manifest grant and does not imply HTTPS or secrets use.

Revision 19 engine compatibility (staging RC 2): deploy this Falcone change to every control-plane copy before the administrator pins worker and builder together to Wasmtime 48.0.12. Uploads accept revisions 18 and 19; the manifest engine selects the revision and builder evidence must match. Direct calls, background sends and flow steps negotiate 49.0.5/48.0.12 at send time, remembering only a validated accepted result per pool address in bounded process memory. Exact HTTP 400 invalid_request / engine_version_mismatch refusals alternate versions with the dispatcher's short pauses for up to ten seconds within the existing deadline, activation and attempt; exhaustion is a retryable 503 NATIVE_WORKER_ENGINE_UNAVAILABLE, or a not-sent background/flow retry. No stored manifest, digest or signature changes. Preparation (function-builds/preparer.mjs, askWorker) sends component digests only; build cancellation deletes Kubernetes build resources and the native adapter has no worker cancel request, so neither sends an engine version. Events, schedules and webhooks start flows, whose Function steps share this dispatch path. The normal way back pins the older worker and builder together while retaining Falcone compatibility; before reverting Falcone itself, pin the older images and roll back or rebuild Functions whose stored versions name 48.0.12. Find them with `SELECT tenant_id, workspace_id, function_id, revision_id FROM function_revisions WHERE runtime_manifest->>'engineVersion' = '48.0.12';`. Before pinning, a Falcone revert alone suffices.
