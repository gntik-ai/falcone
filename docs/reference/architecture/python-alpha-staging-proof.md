# Python alpha staging proof

The in-cluster Jobs described below are the staging execution path for #2219.
The original local driver remains available for compatibility.
Issue #2169 adds an opt-in real-stack journey to the deployment gate:

```sh
PYTHON_ALPHA_STAGING_CONFIG=/operator/alpha-journey.json \
  node --test tests/e2e/deployment/python-alpha-staging.test.mjs
```

Without configuration it visibly skips and records no proof. With configuration,
alpha off fails with `ALPHA_NOT_ENABLED`. Missing prerequisites, refused moves,
failed smoke tests, skipped smoke steps and mismatched results fail without
creating evidence. This checkout has not been run against falcone-staging.
The administrator runs it after merge using the deployed alpha prerequisites.

## Pinned owner workload

The administrator's 20 December decision reduces this alpha proof to the one
published Python workload, `json-transform`. The three byte-identical owner files
(`handler.py`, `request.json`, `cases.json`) are pinned under
`tests/fixtures/python-alpha/json-transform/`. The adjacent `provenance.json`
records the source repository, full commit
`7b911fb8d266e23cbbf8f07df9298196a74a61f4`, upstream paths and each file's SHA256.
The reader verifies those digests before using the fixed request and expected
result. No source is published for `text-regex` or `hash-sha256`; neither is
invented or exercised, and generated evidence names both as not published.

The published source exposes `Handler.handle(bytes)`. The journey appends a thin
`handle(params)` JSON adapter to the unchanged imported source for both Knative
and native. Operator-built components must use these exact combined source bytes
and the `handle` entry point. The generated evidence records the deployed source
digest separately from all three owner file digests. To obtain the source bytes
without building anything, use `readOwnerWorkloads()` exported by
`tests/support/python-alpha-staging.mjs` and its first workload's `source` field.

## Operator configuration

The seeded proof command takes function IDs from ids.json
and reuses the deployed revision; its settings need no component or payload
paths. The configuration below also supports standalone staging runs.

Supply a credential-free JSON configuration with these fields:

| Field | Meaning |
| --- | --- |
| `tenantId`, `workspaceId` | Dedicated, quiescent test tenant/workspace |
| `functions` | One existing reusable function record, described below |
| `namedWorkspaceId` | Separate workspace for administrator-selected dry runs |
| `namedFunctionIds` | Explicit administrator-selected function IDs |
| `smoke.function`, `smoke.workflow` | Optional argument arrays overriding the shipped staging smoke journeys |
| `evidencePath` | New output file under `docs/`, unique for the recorded run |

For standalone staging runs, each `functions` entry has `workload`,
`functionId`, `componentPath` and
`payloadPath`. The last is the credential-free prebuilt deploy object documented
in [Python deployment](python-prebuilt-alpha.md), excluding `componentBase64`;
the journey reads component bytes locally and supplies that field. It checks
source and artifact digests, calls PATCH deploy itself and reads the active
revision binding. Already-placed worker files may be reused by digest. It builds
nothing and pulls no image. Reuse this same function on reruns: identical
component bytes must not be assigned to different revisions in the same pool.

The test workspace must contain exactly the configured function. It is
never a workspace containing other users' functions. The move command operates
on the whole workspace. Pause other callers for the full run, as required by
[the migration command](python-workspace-migration.md). Function IDs and the
installation allow-list are supplied at runtime, never compiled into the test.
The journey does not manage Kubernetes namespaces; namespace ownership rules
remain the responsibility of the existing smoke journey runners.

Use the migration command's operator environment: `DATABASE_URL`,
`FUNCTIONS_MIGRATION_OPERATOR_TOKEN`, `FUNCTIONS_MIGRATION_API_URL`,
`NATIVE_WORKER_READINESS_URL`, `FUNCTIONS_INSTALLATION_SCOPE`,
`FUNCTIONS_NATIVE_ALPHA`, `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST`, and existing private
artifact/execution settings. Set `FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN` to
the operator credential bound to the named workspace; the test-workspace token
is never reused across that authorization boundary. Staging must have its signing key, dispatcher token,
worker trust roots and digest-addressed component files installed. Credentials
are read only from the environment, never configured in this JSON or evidence.
The API and database must belong to the same staging installation.

Smoke commands must target that real installation and produce Node TAP summaries
with nonzero tests, zero failures, zero skips and zero todos. The proof Job defaults
to the shipped real function and workflow staging journeys described below.
Overrides must meet the same requirements; local executor doubles and repository
scaffolds are not staging smoke certification.

## Recorded proof and rollback

Acceptance for #2169 uses only `json-transform` in `alpha-functions`, shared
with the wave-7 flows proof; Python functions run in wave 8. falcone-staging has
no Knative and must not install it for this proof. The proof reads the control
plane's `GET /v1/platform/runtime/knative` status: `mode: disabled` declares
absence; `managed` and `external` require the legacy comparison even when
unhealthy. `FUNCTIONS_KNATIVE_AVAILABLE=true|false` can explicitly override this
source. Invalid statements and failed status reads refuse the proof; HTTP
errors and timeouts never imply absence. The resolved statement is passed to
the migration subprocess for selection-only move-back verification. Before any move, the starting selection must be
`knative` (the selection restored by the flows proof), otherwise the journey
fails with `PYTHON_STARTING_SELECTION_MISMATCH`.

With Knative present the journey retains the legacy synchronous activation and
compares the native result with both that result and the owner's expected result.
A declared-present Knative returning 404 still fails. Without Knative, it makes
no legacy invocation, records `legacyBaseline` as
`absent: installation declares no Knative`, and compares the native result only
with the owner's expected result for the pinned `items` input. Evidence labels
this `owner-expected`, never a Knative comparison.

The journey deploys or reuses the component and calls the migration command with
`--verification-input` containing the workload input. Move and move-back use
that input. Without Knative, move-back verifies backend selection and generation
only and records `selection-only`; it makes no invocation. Native calls allow
at most three warm-up attempts within a 180-second ceiling, including hung calls.
Both migration verification and the measured native call record attempt count
and duration in milliseconds. Exhaustion fails without successful evidence;
result comparison failures are not retried. Persisted activation backend, status,
result, public activation-history membership and stable function ID are checked.
The Functions API reports no public URL in its detail or invocation response.
The recorded `derivedInvocationUrl` is constructed from the function ID, so public
URL comparison is explicitly listed under `notTested`, not counted as a check.

It runs the migration command in dry-run mode over the separate named workspace
and records each selected function as pass or refused with diagnostic codes.
It runs both smoke journeys and finally moves its test functions back to Knative,
including after an invocation or smoke failure. On staging this restores selection only. A rollback failure fails the
journey and requires operator inspection; it never creates successful evidence.
If a step and the move back both fail, an AggregateError retains the step failure
first and as its cause, followed by the move-back failure.

Only after all steps pass does the run create `evidencePath`, refusing overwrite.
The generated JSON records commit, UTC time, owner fixture pins, source/artifact
digests, revision IDs, selection/revision generations, warm-up, comparison kind and measured activation IDs.
No legacy activation is claimed when Knative is absent.
It omits raw source, inputs, outputs and credentials. It explicitly excludes
production readiness, security, load, isolation, egress, async invocation and
migration of the named real functions. No evidence file is hand-authored here.
The administrator reviews the January 4–6 run's generated file and activation
records. Reverting this change removes the journey.

## In-cluster seed and proof Jobs (#2219)

The published `ghcr.io/gntik-ai/in-falcone-control-plane` image also carries
`/repo/scripts/alpha-proof.mjs`, the pinned Python fixture, migration tools and
journey modules. Use its release digest for both Jobs, with working directory
`/repo`. Python 3 is included for the migration source validator. These commands
need no Git client, GitHub credential, push access or local evidence directory:

```sh
node /repo/scripts/alpha-proof.mjs seed
node /repo/scripts/alpha-proof.mjs run python-functions
```

Both commands require `ALPHA_PROOF_SCOPE=falcone-staging` and the in-cluster
service account namespace must be `in-falcone-staging`. Missing scope,
`production`, `prod`, and even the generic name `staging` are refused. The
`flows` journey is documented in [Flow alpha staging proof](../../contracts/workflow/alpha-staging-proof.md); unknown journey
names are errors. The deployment test gate visibly skips each unconfigured
journey and never treats the skip as staging proof.

### Seed inputs and outputs

The seed authenticates through `/v1/auth/login-sessions` using the existing
bootstrap platform administrator credential. Mount its OpenBao record as JSON
with `username` and `password`, pointed to by
`ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE`. Nothing copies this credential to disk
or emits it. `FUNCTIONS_MIGRATION_API_URL` is the HTTPS Falcone API origin.
`ALPHA_PROOF_BAO_URL` is the HTTPS OpenBao origin;
`ALPHA_PROOF_BAO_TOKEN_FILE` points to the mounted OpenBao authorization token.
Use `NODE_EXTRA_CA_CERTS` for the installation's private HTTPS trust roots.
Requests do not follow redirects or retain upstream error bodies.

`ALPHA_PROOF_BAO_PATH` is a KV v2 **API path**, including its mount and `data`
segment. The seed stores create-only records below it:
`functions/operator`, `functions/test`, `flows/operator`, `flows/test`,
`dry-run/operator`, and `dry-run/test`. Each contains `clientId`, `clientSecret`
and `tokenEndpoint`. OpenBao CAS zero prevents accidental overwrite. Keycloak
creates these credentials inside the cluster; the seed never writes credentials
to a local file, ConfigMap, log or evidence. The test records are workspace
service accounts; operator records are scoped platform clients.

The seed reserves tenant slug `alpha-proofs` and workspace slugs
`alpha-functions`, `alpha-flows`, and `alpha-dry-run`. The third workspace keeps
the named dry-run targets of #2169 separate from its mutable functions proof. It
creates the Python `json-transform` function from the verified pinned fixture
and a Python dry-run target using the same fixture. It reuses existing records
and credentials. A second successful run performs no writes. Run only one seed
Job at a time; inconsistent ConfigMap or partial privileged-client state fails
closed for administrator inspection rather than adopting or rotating records.

`ALPHA_PROOF_IDS_CONFIGMAP` names the ConfigMap created via the Kubernetes API.
Its `ids.json` contains `tenantId`, `workspaceId`, `flowsWorkspaceId`,
`namedWorkspaceId`, `functions`, `namedFunctionIds`,
`flows: {nativeFlowId, refusedFlowId, functionId}`, and `allowList` (the two
Python function ids). It contains no credentials. Configure the control plane
and worker's installation allow-list from these ids before running the proof;
the runner's own environment cannot enable a server-side allow-list.

### Platform operator authorization

The existing workspace service-account create endpoint accepts
`alphaProofOperator: true` only for a verified platform superadmin, with both
`ALPHA_PROOF_SCOPE=falcone-staging` and
`FUNCTIONS_INSTALLATION_SCOPE=non-production` on the control plane and executor. The create endpoint also checks
the reserved tenant, workspace slugs and staging environment. Default and
production installations refuse this mode. Configure the existing
`KEYCLOAK_ISSUER` (or `KEYCLOAK_JWKS_URL`) and `KEYCLOAK_AUDIENCE` explicitly.

These disabled-at-creation clients live in the configured platform realm. Each
receives fixed tenant/workspace claims and the existing `platform_operator`
role, and is enabled only after its revocation handle is stored. The migration
endpoint's platform trust and verified scope checks remain required. Only a
platform superadmin can issue, rotate, revoke or delete these credentials;
tenant administrators cannot retrieve them. Their tokens use the existing
revocation and rotation check, including absent-state refusal, enabled only for
these named clients in this explicit non-production installation.

### Proof inputs and evidence hand-over

Mount `ALPHA_PROOF_CREDENTIALS_FILE` as JSON with `functions` and `dry-run`
properties, each populated by ExternalSecrets from the corresponding OpenBao
operator record. The runner obtains client-credentials tokens and renews them
between API operations and migration commands. Mount the database connection
string at `ALPHA_PROOF_DATABASE_URL_FILE`. The seed does not provision a new
control-plane database credential. Use the existing installation's scoped
migration database access through ExternalSecrets.

Mount credential-free `ALPHA_PROOF_SETTINGS_FILE` with the `functions` component
and payload paths when not reusing the seeded component. Optional
`smoke.function` / `smoke.workflow` command arrays override the defaults:
`node --test tests/staging-smoke/functions.test.mjs` and
`node --test tests/staging-smoke/workflows.test.mjs`. Both ship in the image.
The seed supplies function ids; no administrator selects test objects or enters
credentials. Smoke commands receive `ALPHA_PROOF_TENANT_ID`,
`ALPHA_PROOF_WORKSPACE_ID`, `ALPHA_PROOF_FLOWS_WORKSPACE_ID`,
`ALPHA_PROOF_NAMED_WORKSPACE_ID`, `ALPHA_PROOF_FUNCTION_IDS`, and
`ALPHA_PROOF_NAMED_FUNCTION_IDS` from the ids ConfigMap (function lists are comma
separated), plus `ALPHA_PROOF_REFUSED_FLOW_ID`. Mount `functions-test` and
`flows-test` keys in `ALPHA_PROOF_CREDENTIALS_FILE`, alongside `functions` and
`dry-run` operator keys (and `flows` for the flows proof). Each value contains
`clientId`, `clientSecret`, `tokenEndpoint`. The runner exchanges test credentials
in memory for each smoke and passes `ALPHA_PROOF_API_URL` and
`ALPHA_PROOF_API_TOKEN` without printing them. The function smoke invokes the
public route and checks its result and activation history. The workflow smoke
starts the seeded control, polls completion and checks its Temporal locator. Fake smoke scaffolds, skipped tests and unavailable components are
failures, not substitutes for real staging journeys. Keep the existing alpha,
readiness, installation scope and private execution settings installed.

Set `ALPHA_PROOF_COMMIT` to the image's full source commit,
`ALPHA_PROOF_IMAGE_DIGEST` to its `sha256:` digest, and `ALPHA_PROOF_RUN_ID` to the
Job's unique run id. `ALPHA_PROOF_EVIDENCE_CONFIGMAP` must be a new name for each
run. Existing evidence is never overwritten, and a failed retry cannot present
an earlier pass as its own proof. Only after every required step passes and the
functions restore their Knative selection does the runner create an immutable ConfigMap with
`evidence.json`, then write those exact bytes to stdout. Inputs, results, source,
authorization and raw exceptions are excluded. Failures report the first failed
step to stderr and create no evidence. Rollback failure cannot replace an earlier
journey failure. Evidence names commit, image digest, UTC time, run id, tenant,
workspaces, function and activation ids, and the limitations of what was tested.

The companion **falcone-charts** change owns the seed/proof Jobs, their ordering,
service accounts and RBAC, ConfigMap names, ExternalSecrets, OpenBao policies,
artifact mounts, installation allow-list wiring and deployment settings. Seed
RBAC needs get/create on its ids ConfigMap; proof RBAC needs get on ids and
get/create on per-run evidence ConfigMaps. Neither command manages namespaces.
The existing smoke runners must follow the namespace ownership switches.
Nothing runs on staging merely because this repository change merges.

After chart sync, the administrator reads the seed log and verifies that a second
sync reuses all objects. For a passing proof, read the Job log and ConfigMap's
`evidence.json` through Argo CD and compare their exact bytes. Give that evidence
to a later Falcone run, which reviews and commits it under `docs/`. The in-cluster
Job has no repository write responsibility. To roll back, revert the change and
stop the Jobs in charts; seeded non-production objects and OpenBao records remain
for the administrator to remove.

### Workflow invoker credential (charts #118 / #119)

The seed also registers `sa-alpha-proof-invoker-<alpha-flows workspace id>`
in `in-falcone-platform`, through the same staging-only platform administrator
path as the proof operator. The audience is exactly the control plane's
`KEYCLOAK_AUDIENCE`, shared with the proof operator's `alpha-proof-audience`
mapper; #119 must use that audience, not the client id. The issuer is the realm
issuer derived from `KEYCLOAK_ISSUER` / `KEYCLOAK_JWKS_URL`.

Mount key `value` of Secret `in-falcone-alpha-workflow-invoke-route` in namespace
`in-falcone-staging` into the seed Job and set
`ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE` to that file. ExternalSecret
`alpha-workflow-invoke-route` supplies it from OpenBao
`secret/alpha/workflow/invoke-route` (falcone-charts #118, PR #122).
The seed requires exactly 64 lowercase hexadecimal characters without a newline;
it never generates, prints, copies to OpenBao or writes this credential to disk.
The existing Secret remains the source of truth for the #119 refresher.

The confidential client allows only `client_credentials`, requests RS256 signing
with the realm's active key, and has fixed tenant/workspace claims and only the
`workspace_operator` role, the least existing invocation role. It can invoke
`flow-json-transform` in `alpha-flows` but cannot deploy functions or invoke another
workspace. A service-account registry revocation handle is persisted before the
client is enabled. Its `sa-alpha-proof-` prefix participates in the existing
staging-only platform revocation check. Retries reuse registered clients and
refuse orphan Keycloak clients; they do not rotate the Secret.

Charts must mount the Secret for seed before enabling this updated seed image.
No worker token or credential is stored in the proof IDs ConfigMap.

## Request-time allow-list and worker fetch handoff

The seed also registers `sa-alpha-proof-fetcher-<alpha-functions workspace id>`.
Set `ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE` to a mounted file containing exactly
64 lowercase hexadecimal characters, without a trailing newline. The seed reads
it into memory and passes it only to the gated registration endpoint. Never put
its contents in settings, evidence, ids.json or chart values. The client uses
client_credentials, RS256, fixed tenant/workspace claims and `KEYCLOAK_AUDIENCE`,
with no assigned realm role. Its revocation handle is stored before enablement.
Registration and fetch require `FUNCTIONS_NATIVE_ALPHA=true`,
`FUNCTIONS_INSTALLATION_SCOPE=non-production` and
`ALPHA_PROOF_SCOPE=falcone-staging`. Fetch accepts only its exact client id and
verified singular workspace binding. The configured worker subject still works.

Set `ALPHA_PROOF_COMPONENT_OCI_DIGEST` to the immutable `sha256:...` manifest
digest published by #2220 in `ghcr.io/gntik-ai/in-falcone-fn-runtime`.
The seed pulls anonymously and verifies the manifest, config and component layer
SHA256 digests before deriving any deployment input. There is no tag fallback.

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

For falcone-charts #120/#121, mount the ids ConfigMap as a directory, without
`subPath`, and set `FUNCTIONS_NATIVE_ALPHA_IDS_FILE` to its `ids.json` path in the
control plane. All three native allow-list checks reread that file on every use;
missing, unreadable or invalid contents refuse admission. When this setting is
absent, `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST` retains its existing behavior.
Mount the same fetcher secret for seed registration and worker client_credentials
requests; derive the client id from ids.json's functions workspace id. Start the
worker pool only after a successful seed component deployment; a written ids
ConfigMap alone does not mean the seed succeeded. No worker subject UUID needs
to be known beforehand. Charts changes belong in the companion repository.

The ids ConfigMap volume must set `optional: true` so the control plane can
start before the first seed creates it. A missing ids.json refuses admission
until the kubelet syncs the volume. Propagation can take a minute or more; the
seed retries only `FUNCTION_NOT_ALLOWLISTED` every five seconds for up to three
minutes, then reports `ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT`. Other deployment
errors fail immediately. Keep worker pools stopped until the seed succeeds.

The seed also creates `flow-json-transform` in `alpha-flows` from the committed
owner Python workload (`python:3.12`, entrypoint `handle`) and publishes
`alpha-native-candidate` (sequence and one `functions.invoke` task) and
`alpha-temporal-control` (parallel function tasks). This workspace remains outside
the native workflow cohort until the flows proof. The dedicated function stays
on Knative, so it is excluded from `allowList`. The flows runner reads the three
`flows` IDs from `ids.json`; optional `settings.flows` IDs must match exactly.
The workflow invoker's workspace binding is `flowsWorkspaceId`; the charts
refresher must use that ID. The fetcher remains bound to the functions workspace.

### Safe runner diagnostics

The seed logs `ALPHA_SEED_PHASE:KUBERNETES`,
`ALPHA_SEED_PHASE:OPERATOR_LOGIN` and `ALPHA_SEED_PHASE:OPENBAO` before
entering each phase. Reauthentication and credential checks may repeat phase lines.

The entry point permits these fixed error messages:

- `ALPHA_NOT_ENABLED`
- `ALPHA_NOT_ENABLED:BACKEND_SELECTION_ROUTE_UNAVAILABLE`
- `ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT`
- `ALPHA_PROOF_API_FAILED`
- `ALPHA_PROOF_BAO_PATH_INVALID`
- `ALPHA_PROOF_BUILD_IDENTITY_REQUIRED`
- `ALPHA_PROOF_COMMAND_UNKNOWN`
- `ALPHA_PROOF_COMPONENT_SOURCE_MISMATCH`
- `ALPHA_PROOF_CREDENTIAL_REQUIRED`
- `ALPHA_PROOF_EVIDENCE_ALREADY_EXISTS`
- `ALPHA_PROOF_FAILED`
- `ALPHA_PROOF_FETCHER_SECRET_REQUIRED`
- `ALPHA_PROOF_FLOW_IDS_MISMATCH`
- `ALPHA_PROOF_HTTPS_REQUIRED`
- `ALPHA_PROOF_INVALID_ID`
- `ALPHA_PROOF_INVOKER_SECRET_REQUIRED`
- `ALPHA_PROOF_NAMESPACE_REFUSED`
- `ALPHA_PROOF_OPERATOR_AUTH_FAILED`
- `ALPHA_PROOF_RESPONSE_INVALID`
- `ALPHA_PROOF_SECRET_IN_EVIDENCE`
- `ALPHA_PROOF_SETTING_REQUIRED`
- `ALPHA_PROOF_TRANSPORT_FAILED`
- `ALPHA_PROOF_UNKNOWN_JOURNEY`
- `ALPHA_SEED_AMBIGUOUS_OBJECT`
- `ALPHA_SEED_IDS_CONFIGMAP_CONFLICT`
- `ALPHA_SEED_INCOMPLETE_COLLECTION`
- `ALPHA_SEED_INVALID_COLLECTION`
- `ALPHA_SEED_SECRET_IN_IDS`
- `MISSING_PREREQUISITE:DATABASE_URL`
- `MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_OPERATOR_TOKEN`
- `MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN`
- `MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_API_URL`
- `MISSING_PREREQUISITE:NATIVE_WORKER_READINESS_URL`
- `MISSING_PREREQUISITE:tenantId`
- `MISSING_PREREQUISITE:workspaceId`
- `MISSING_PREREQUISITE:namedWorkspaceId`
- `MISSING_PREREQUISITE:evidencePath`
- `MISSING_PREREQUISITE:namedFunctionIds`
- `MISSING_PREREQUISITE:functionId`
- `MISSING_PREREQUISITE:ACTIVATION_HISTORY`
- `MISSING_PREREQUISITE:NAMED_FUNCTION_NOT_FOUND`
- `MISSING_PREREQUISITE:EXISTING_STAGING_FUNCTION_SMOKE`
- `MISSING_PREREQUISITE:EXISTING_STAGING_WORKFLOW_SMOKE`
- `MISSING_PREREQUISITE:FLOW_ALPHA_OPERATOR_TOKEN`
- `MISSING_PREREQUISITE:FLOW_ALPHA_API_TOKEN`
- `MISSING_PREREQUISITE:FLOW_ALPHA_API_URL`
- `MISSING_PREREQUISITE:component:json-transform`
- `MISSING_PREREQUISITE:prebuilt-payload:json-transform`
- `MISSING_PREREQUISITE:COMPONENT_OR_PAYLOAD:json-transform`
- `MISSING_CONFIG:workspaceId`
- `MISSING_CONFIG:tenantId`
- `MISSING_CONFIG:nativeFlowId`
- `MISSING_CONFIG:refusedFlowId`
- `MISSING_CONFIG:functionId`
- `MISSING_CONFIG:evidencePath`
- `ACTIVE_REVISION_ARTIFACT_MISMATCH`
- `ACTIVE_REVISION_PROFILE_MISMATCH`
- `ACTIVE_REVISION_RUNTIME_MISMATCH`
- `ACTIVE_REVISION_SOURCE_MISMATCH`
- `ALPHA_SHAPE_REQUIRED`
- `API_ORIGIN_MUST_NOT_CONTAIN_CREDENTIALS_OR_QUERY`
- `COMPONENT_DIGEST_MISMATCH`
- `COMPONENT_SOURCE_MISMATCH`
- `DEDICATED_TEST_WORKSPACE_REQUIRED`
- `EVIDENCE_PATH_MUST_BE_UNDER_DOCS`
- `FLOW_NOT_SUCCESSFUL`
- `FUNCTION_BINDING_MISMATCH`
- `FUNCTION_INVOKE_REQUIRED`
- `FUNCTION_NOT_PYTHON`
- `LOCATOR_BACKEND_MISMATCH`
- `NAMED_WORKSPACE_MUST_BE_SEPARATE`
- `NEW_FUNCTION_ACTIVATION_REQUIRED`
- `ONE_FUNCTION_TASK_REQUIRED`
- `OWNER_FIXTURE_DIGEST_MISMATCH`
- `PUBLIC_ACTIVATION_HISTORY_MISSING`
- `PUBLIC_INVOCATION_FAILED`
- `REUSED_WORKLOAD_FUNCTIONS_REQUIRED`
- `SEQUENCE_REQUIRED`
- `TEST_WORKSPACE_MUST_START_OUTSIDE_COHORT`
- `MIGRATION_COMMAND_FAILED`
- `MIGRATION_REPORT_INVALID`
- `STAGING_API_UNAVAILABLE`
- `STAGING_FUNCTION_SMOKE_FAILED`
- `STAGING_WORKFLOW_SMOKE_FAILED`
- `UNKNOWN_STAGING_SMOKE`

It also permits `ALPHA_PROOF_SCOPE_REFUSED:<reason>: only falcone-staging is permitted`
with reason `missing`, `production` or `unsupported`;
`ALPHA_PROOF_SETTING_REQUIRED:<variable>` with a runner setting name only;
`ALPHA_PROOF_API_FAILED:<HTTP status>:/v1/<first resource segment>`
(or `/` for other routes); `ALPHA_PROOF_TRANSPORT_FAILED:<target host>:<cause code>`;
`STAGING_API_HTTP_<HTTP status>` (optionally followed by `:` and an empty
diagnostic or `FUNCTION_NOT_ALLOWLISTED`, `FORBIDDEN`, `NO_ROUTE`,
`ALPHA_NOT_ENABLED`); and Kubernetes `.code` values
`KUBE_HTTP_<HTTP status>`, `KUBE_CONFIG_UNAVAILABLE`, `KUBE_RESPONSE_INVALID`,
`KUBE_REQUEST_FAILED`, and `KUBE_DRAIN_TIMEOUT`. HTTP statuses have three digits
from 100 through 599. The transport cause is a recognized network or TLS code,
or `UNKNOWN`; upstream exception messages are discarded.

Only exact fixed messages pass through; assertion messages expanded with actual
values are rejected. All other errors become `ALPHA_PROOF_COMMAND_FAILED`.
Response bodies, JSON
parser messages, file paths, credentials and tokens are never error output.

The allowed transport cause codes are:

- `ECONNREFUSED`
- `ECONNRESET`
- `ENOTFOUND`
- `EAI_AGAIN`
- `ETIMEDOUT`
- `EHOSTUNREACH`
- `ENETUNREACH`
- `CERT_HAS_EXPIRED`
- `DEPTH_ZERO_SELF_SIGNED_CERT`
- `SELF_SIGNED_CERT_IN_CHAIN`
- `UNABLE_TO_VERIFY_LEAF_SIGNATURE`
- `UND_ERR_CONNECT_TIMEOUT`
- `UNKNOWN`

The required-setting suffix permits these variable names:

- `ALPHA_PROOF_DATABASE_URL_FILE`
- `ALPHA_PROOF_BAO_TOKEN_FILE`
- `ALPHA_PROOF_BAO_PATH`
- `ALPHA_PROOF_BAO_URL`
- `ALPHA_PROOF_COMMIT`
- `ALPHA_PROOF_COMPONENT_OCI_DIGEST`
- `ALPHA_PROOF_CREDENTIALS_FILE`
- `ALPHA_PROOF_EVIDENCE_CONFIGMAP`
- `ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE`
- `ALPHA_PROOF_IDS_CONFIGMAP`
- `ALPHA_PROOF_IMAGE_DIGEST`
- `ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE`
- `ALPHA_PROOF_RUN_ID`
- `ALPHA_PROOF_SETTINGS_FILE`
- `ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE`
- `FUNCTIONS_MIGRATION_API_URL`

## Window and post-deployment checks for #2237

The image pin updates automatically after merge. The administrator syncs
falcone-staging with prune false. No additional chart setting is required:
the existing control-plane runtime status supplies the installation statement.

The wave-8 runner accepts the no-baseline report and writes installation-specific
steps, the owner-expected match, warm-up attempts and duration, and selection-only
rollback verification to its immutable evidence ConfigMap. It omits the legacy
comparison claim. Regression tests run a real no-Knative journey through the runner
and refuse reports mixing legacy and no-baseline evidence.

The Python non-production window opens on 2026-12-23 under owner matrix revision 7.
Before that date component upload and fetch must refuse. From that date the
seed preflight accepts the pinned json-transform component and proceeds through
component upload and fetch; any later failure must report its own code rather
than the window's `PYTHON_ALPHA_REFUSED`. Wave 8
must show no `GW_REVISION_UNAVAILABLE` or `PUBLIC_INVOCATION_FAILED`, record no
legacy baseline, confirm the owner-expected result match and warm-up, and verify
move and move-back (the latter by selection). After merge, the image updater moves the chart pin;
the administrator syncs falcone-staging with prune false.
Revert the merge to roll back, then sync the updated pin; no stored data undo is
needed.
