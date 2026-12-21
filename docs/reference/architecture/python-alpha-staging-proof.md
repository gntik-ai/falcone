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

Supply a credential-free JSON configuration with these fields:

| Field | Meaning |
| --- | --- |
| `tenantId`, `workspaceId` | Dedicated, quiescent test tenant/workspace |
| `functions` | One existing reusable function record, described below |
| `namedWorkspaceId` | Separate workspace for administrator-selected dry runs |
| `namedFunctionIds` | Explicit administrator-selected function IDs |
| `smoke.function`, `smoke.workflow` | Argument arrays for existing real staging smoke journey commands |
| `evidencePath` | New output file under `docs/`, unique for the recorded run |

Each `functions` entry has `workload`, `functionId`, `componentPath` and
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
with nonzero tests, zero failures, zero skips and zero todos. Choose the existing
function and workflow staging journeys from the administrator's runner; local
executor doubles and repository scaffolds are not staging smoke certification.
There is no default command that silently substitutes a local test.

## Recorded proof and rollback

The journey deploys source to Knative, retains each synchronous result, deploys
its component, calls `scripts/migrate-python-workspace.mjs`, then invokes the
invocation endpoint derived from the same function ID with the same input.
It checks persisted activation backend, status and result, public activation-history membership, stable function ID,
selection generations and equality with the owner's expected result. The move
command may produce an additional verification activation between the measured
Knative and native invocations; both measured activation IDs are recorded.
The Functions API reports no public URL in its detail or invocation response.
The recorded `derivedInvocationUrl` is constructed from the function ID, so public
URL comparison is explicitly listed under `notTested`, not counted as a check.

It runs the migration command in dry-run mode over the separate named workspace
and records each selected function as pass or refused with diagnostic codes.
It runs both smoke journeys and finally moves its test functions back to Knative,
including after an invocation or smoke failure. A rollback failure fails the
journey and requires operator inspection; it never creates successful evidence.
If a step and the move back both fail, an AggregateError retains the step failure
first and as its cause, followed by the move-back failure.

Only after all steps pass does the run create `evidencePath`, refusing overwrite.
The generated JSON records commit, UTC time, owner fixture pins, source/artifact
digests, revision IDs, selection/revision generations and both activation IDs.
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
`namedWorkspaceId`, `functions`, `namedFunctionIds`, and `allowList` (the two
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
and payload paths and `smoke.function` / `smoke.workflow` command arrays described
above. Component files and the existing real-stack smoke entry points must be
available at those paths in the Job (for example via read-only mounted artifacts).
The seed supplies function ids; no administrator selects test objects or enters
credentials. Smoke commands receive `ALPHA_PROOF_TENANT_ID`,
`ALPHA_PROOF_WORKSPACE_ID`, `ALPHA_PROOF_FLOWS_WORKSPACE_ID`,
`ALPHA_PROOF_NAMED_WORKSPACE_ID`, `ALPHA_PROOF_FUNCTION_IDS`, and
`ALPHA_PROOF_NAMED_FUNCTION_IDS` from the ids ConfigMap (function lists are comma
separated). Mount the generated test credentials at the paths expected by those
smoke entry points through ExternalSecrets. Fake smoke scaffolds, skipped tests and unavailable components are
failures, not substitutes for real staging journeys. Keep the existing alpha,
readiness, installation scope and private execution settings installed.

Set `ALPHA_PROOF_COMMIT` to the image's full source commit,
`ALPHA_PROOF_IMAGE_DIGEST` to its `sha256:` digest, and `ALPHA_PROOF_RUN_ID` to the
Job's unique run id. `ALPHA_PROOF_EVIDENCE_CONFIGMAP` must be a new name for each
run. Existing evidence is never overwritten, and a failed retry cannot present
an earlier pass as its own proof. Only after every required step passes and the
functions return to Knative does the runner create an immutable ConfigMap with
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

The seed also registers `sa-alpha-proof-invoker-<alpha-functions workspace id>`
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
`json-transform` in `alpha-functions` but cannot deploy functions or invoke another
workspace. A service-account registry revocation handle is persisted before the
client is enabled. Its `sa-alpha-proof-` prefix participates in the existing
staging-only platform revocation check. Retries reuse registered clients and
refuse orphan Keycloak clients; they do not rotate the Secret.

Charts must mount the Secret for seed before enabling this updated seed image.
No worker token or credential is stored in the proof IDs ConfigMap.
