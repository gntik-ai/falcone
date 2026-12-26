# Functions source build (beta, non-production)

Status: beta, `falcone-staging` only. The build confinement is **not security-qualified**; nothing here is a
production or security-qualification claim.

## Switches

| Variable | Meaning |
| --- | --- |
| `FUNCTIONS_SOURCE_BUILD=beta` | Off by default. Effective only with `FUNCTIONS_NATIVE_ALPHA=true` and `FUNCTIONS_INSTALLATION_SCOPE=non-production`. |
| `FUNCTIONS_SOURCE_BUILD_TESTERS` | Comma-separated user names allowed to build. Others receive `403 SOURCE_BUILD_NOT_ALLOWED` and nothing is created. |
| `FUNCTIONS_BUILD_NAMESPACE` | Namespace of the build Jobs, ConfigMaps and Secrets. |
| `FUNCTIONS_BUILDER_IMAGE` | Builder image, pinned by digest. |
| `FUNCTIONS_BUILD_UPLOAD_URL_BASE` | In-cluster base URL the builder posts its result to. |
| `FUNCTIONS_BUILD_UPLOAD_HOST_IP` | Optional IPv4/IPv6 address. When set, the build pod gets one `hostAliases` entry mapping it to the host name of `FUNCTIONS_BUILD_UPLOAD_URL_BASE` (for build namespaces without DNS); the URL keeps its host name, so TLS still checks it. Any other value is refused as `BUILD_CONFIG_INVALID`. Unset to roll back. |
| `FUNCTIONS_BUILD_UPLOAD_CA_FILE` / `FUNCTIONS_BUILD_UPLOAD_CA_PEM` | CA the upload container trusts (optional). |

## Flow

1. `POST`/`PATCH /v1/functions/actions` with a `python:3.12`, `nodejs:18`, `nodejs:20`, `nodejs:22`, `typescript` or `go:1.26` Function saves the source as before and queues a row
   in `function_builds`; the `202` carries `buildId`. A newer deploy supersedes an unfinished build (`SUPERSEDED`,
   its Job is deleted, its upload is refused). The last published revision keeps serving.
2. The runner (control plane, every 5 s and after each deploy) starts queued builds: at most 2 at once and 1 per
   workspace. Each build is one Job: init container `build`, then container `upload`. The source lives in a
   ConfigMap and the one-time token in a Secret, both owned by the Job; only `upload` mounts the token.
   The Job has no service-account token, runs non-root with a read-only root file system, drops all capabilities,
   uses the `RuntimeDefault` seccomp profile, has CPU, memory and storage limits, `activeDeadlineSeconds: 420` and
   `ttlSecondsAfterFinished: 600`.
3. `POST /v1/internal/function-builds/{buildId}/result` is authenticated only by the build's one-time token
   (compared in constant time, accepted once, expiring with the deadline). A repeat of an upload, even one that
   already succeeded, is refused with `401` because the token is spent. A user error is stored with code, message and line. On success the control plane
   fills scope, grants, budgets and configuration itself, runs the component checks for the selected profile (all Python checks remain enforced),
   activates the revision and selects the native engine in one transaction.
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
it is transpiled without type checking. JavaScript and TypeScript do not support plain settings; their native
limits use the same validation and installation ceilings as Python. Their input files are `source.js` and
`source.ts`; Python continues using `source.py`. No npm packages are supported.

Go (`go:1.26`, input `source.go`) is one more table entry, with profile `go-wasi-v1` and the owner's
`goBuildAllowance` (same window and non-production scope). The entry point is always `Main`
(`func Main(params map[string]any) (any, error)`); another one is refused. Plain settings are refused and the
time and memory limits are the ones above. One source file, standard library only, no network, no real clock.
A refused import such as `net/http` fails the build with the builder's code and line.
Two component checks differ from JavaScript because the Go builder differs: its result carries no `language` or
`engine` claim and reports `typeChecked: true`, and its imports are any subset of the allowance (JavaScript and
Python must still carry exactly theirs). A published Go revision gets `maxHostCalls: 1024`, the builder's figure,
because the runtime draws `wasi:random` and each log line is a host call; Python and JavaScript keep 1.

A further language (Java, .NET) is a new table entry with its starter example and catalog strings. A builder with a
different result shape is described by the entry's `componentPolicy`.

The revision 9 owner matrix is imported byte-for-byte at
`38f9e23dbe122442e2279749c6675d2eab460ad2` into `docs/contracts/language-profile-matrix.*`.
`language-profile-provenance.json` records its hashes and Git blobs. Reproduce the import with
`node scripts/import-language-profiles.mjs OWNER_CHECKOUT 38f9e23dbe122442e2279749c6675d2eab460ad2`.
The earlier frozen Python import and its regression tests stay intact; the contract test also checks that
revision 9 retains exactly the same Python policy.

This pin deliberately follows the JavaScript/TypeScript revision 8 merge (owner issue #524,
PR #528) named by the implementation issue. Revision 9 (owner issue #531) changes the shared
Dockerfile and therefore the JavaScript compiler `recipeDigest` and enclosing `digest`.
Its JavaScript tools, limits and allowance remain unchanged. The later pin keeps component
validation aligned with that builder recipe. The same pin enables Go source builds; no matrix file changed for Go.

Existing Node.js Functions keep their stored runtime and backend selection until their owner redeploys.
Nothing migrates at startup or on reads. A failed redeployment leaves the previous published revision serving.
Staging needs a builder image built from owner commit
`38f9e23dbe122442e2279749c6675d2eab460ad2`, or a later commit with the same JavaScript
compiler identity (and the same Go identity), pinned by image digest through falcone-charts. A revision 8 builder image
from owner PR #528 is refused with `COMPILER_DIGEST_MISMATCH`: its JavaScript compiler
`recipeDigest` and `digest` do not match the pinned revision 9 record.
After administrator sync, a named tester must verify console, API and flow calls on staging for both examples,
and verify a syntax error reports its source line while the previous revision serves. Revert this merge and
the image pin to roll back; built revisions remain stored.
