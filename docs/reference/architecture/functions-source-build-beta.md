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

1. `POST`/`PATCH /v1/functions/actions` with a `python:3.12` Function saves the source as before and queues a row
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
   fills scope, grants, budgets and configuration itself, runs `deployPythonComponent` with its checks unchanged,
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
