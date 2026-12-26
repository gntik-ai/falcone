# Flow alpha staging proof

Issue #2166 records an alpha run, not a parity or production qualification.
No staging proof is committed by implementation. The #2219 seed and charts
Job supply credentials through OpenBao and mounted Secrets; never request or
copy those credentials into the sandbox. Run only after #2163, the cohort administration
and activity bridge changes, falcone-workflow and its worker are deployed.

## Workspace command

Run in the executor's staging environment with its metadata database, JWT trust
and native signing configuration. Pipe the operator assertion through stdin
from the credential manager; never put it in arguments or a file.

```sh
node apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs \
  test-workspace 0 'Staging workspace publication' --workspace
```

The command enumerates this workspace's definitions and submits each latest
immutable published version to the real alpha definition API. Its JSON report
lists accepted versions, unsupported-node refusals with their reason, and drafts
as `NO_PUBLISHED_VERSION`. Only accepted definitions replace workspace membership;
other workspaces retain theirs. Transport errors or invalid plans abort membership
publication. The prior active version provides concurrency protection. Empty
explicit entries still remove the workspace cohort as documented in
[native cohort administration](native-alpha-cohort.md).

## Recorded journey

Reserve the idle `alpha-functions` workspace with exactly two published flows. The
function is `json-transform` (`functions[0]`), the only native Function; both
proofs use it as one identity. The native candidate must contain a sequence
and exactly one task with `taskType: functions.invoke` and `input.actionId` equal
to the configured function ID. All its nodes must be sequence or task nodes.
The control flow must contain a node refused by the deployed alpha, yet complete
without manual intervention on Temporal (a parallel node).
The proof seed creates `alpha-native-candidate` and `alpha-temporal-control` in
`alpha-functions` through the flow definition APIs and publishes both flows. The
candidate is one `functions.invoke` of `json-transform` with a literal input. The
control is two parallel branches of short `wait` nodes with no `functions.invoke`:
the alpha engine refuses it and Temporal completes it. `json-transform` is native
and on the native functions allow-list. `alpha-flows` and what it holds are not
touched, and no flow-specific Function (`flow-json-transform`) exists.
The workspace must initially be outside the cohort.

Run the existing charts alpha-proof Job with command
`node scripts/alpha-proof.mjs run flows`, scope `falcone-staging`, and namespace
`in-falcone-staging`. Deploy an image containing this journey first. The #2219
seed's IDs ConfigMap supplies `tenantId`, `flowsWorkspaceId` and
`flows: {nativeFlowId, refusedFlowId, functionId}`. The runner uses
`flowsWorkspaceId` (the `alpha-functions` workspace) as this journey's workspace.
The runner reads all three fixture IDs from `ids.json`. The settings `flows`
object is optional; any supplied ID must equal its seeded ID or the runner refuses.
The workflow invoker is `sa-alpha-proof-invoker-<alpha-functions workspace id>`
and can invoke functions only in that workspace.

The mounted credentials JSON must expose `flows` (mapped to the existing `functions/operator`
record) and `flows-test` (mapped to the existing `functions/test` record), each containing
`clientId`, `clientSecret`, and `tokenEndpoint`. The runner exchanges both only
in memory. Use the existing `ALPHA_PROOF_*` mounted paths, build identity,
unique run ID and evidence ConfigMap settings, `FUNCTIONS_MIGRATION_API_URL`
for the public HTTPS origin, and the executor's JWT and `FLOWS_NATIVE_*`
configuration. `FLOWS_NATIVE_ALPHA` must be `true`; disabling it fails the run.
Do not store or print credentials or enable shell tracing.

The runner executes without Git or a writable checkout, using the deployed
`ALPHA_PROOF_COMMIT`. It publishes identical secret-free JSON to its log and
an immutable evidence ConfigMap only after every check and cleanup passes.
Retrieve those actual bytes after the Job succeeds and commit them under
`docs/`; never create a placeholder or reconstruct proof from expected results.
Missing mounted settings in the local test suite skips registration and records
no proof. No journey step may skip.

The flows proof publishes the workspace, verifies acceptance and refusal, and
selects the native Function backend. Its `warm-function` step then calls
`POST /v1/functions/actions/{functionId}/invocations` directly with the owner's
json-transform sample input. Warm-up uses `FLOW_ALPHA_OPERATOR_TOKEN`: the
Job's existing `flows` credential, mapped to `functions/operator`, whose
workspace-admin role permits Function invocation in the owning workspace.
No additional falcone-charts credential is required; charts must pin the new
Falcone image. The `flows-test` credential continues to start and poll flows.

The derived json-transform component has a 120000 ms execution budget to include
cold compilation; other Functions retain their defaults. The dispatcher's HTTP
wait follows the attempt deadline plus 1000 ms, with a 60000 ms minimum and the
configured `NATIVE_EXECUTION_MAX_LIFETIME_SECONDS` maximum. A maximum below 60
seconds is refused because it cannot satisfy both bounds.

Warm-up allows at most 180 seconds including retries, retries only timeout or
unavailable answers, and requires a successful activation on the native backend.
Other failures end the proof. Evidence records warm-up attempts and duration in
milliseconds. The activation baseline is taken after warm-up, so warm-up
activations cannot satisfy the flow activation check. On failure the journey
still restores the Function selection and removes the cohort. The rehearsal
never warms the Function; the Python proof and its window are unchanged.

The journey then starts
through the public route, polls for terminal success, checks the native locator
and cohort version, and requires exactly one new successful activation of the
dedicated function. It then completes the refused flow through the public route
and verifies its Temporal locator. Keep the workspace idle to make the activation
comparison unambiguous. The journey always attempts cohort removal after
publication, including on failure. Concurrent cohort changes fail rollback rather
than overwriting another operator's work; resolve these using the latest version.

Only after all checks and rollback pass does the run publish evidence.
It refuses to overwrite previous evidence. Evidence names the deployed commit,
UTC time, workspace, execution IDs, native engine run ID, activation ID, checks
and deferred capabilities. Inputs, results and credentials are excluded. The
administrator should retain the generated file with the recorded 4–6 January
run and inspect the named run and activation records.

Deferred: timers, approvals, schedules, SSE history, in-flight migration, parity,
and production readiness. Published engine definitions remain unused after
rollback. No live staging run has been certified by the local unit tests.

## Implementation validation and staging prerequisite

The local unit tests cover workspace publication, mounted-credential routing,
complete flow evidence, refusal after any skipped step, and switch-off failure.
They do not certify staging. This sandbox has no Kubernetes CLI, alpha-proof mounted settings or
service-account mount for administering the staging Job. The remaining step is to deploy this implementation in the charts
Job image, run the seed to prepare both flows and the candidate flow on `json-transform` in alpha-functions,
run that Job on falcone-staging, and retain its actual evidence. No recorded
run evidence is included until that post-deployment step succeeds.

The functions proof defaults to the shipped `node --test` entry points
`tests/staging-smoke/functions.test.mjs` and
`tests/staging-smoke/workflows.test.mjs`. Mount `functions-test` and `flows-test`
in the credentials JSON alongside the operator keys. Each credential has
`clientId`, `clientSecret` and `tokenEndpoint`. The runner passes only an in-memory
short-lived token as `ALPHA_PROOF_API_TOKEN`, with `ALPHA_PROOF_API_URL` and seeded
IDs. The workflow smoke checks completion and the database Temporal locator;
the function smoke checks the public result and activation history. Missing
credentials, routes or objects fail; neither journey skips or uses doubles.

## Rehearsal before the Python window

Run `node scripts/alpha-proof.mjs run flows-rehearsal` with the same environment,
mounted credentials, seeded IDs and scope as `run flows`. Use a separate, unique
run ID and evidence ConfigMap. The companion falcone-charts Job supplies this
command; synchronize falcone-staging after the updated image is deployed.

The rehearsal runs `preflight`, `publish`, `native-refused`, `temporal`, then
`move-back`. Preflight checks that the control contains only parallel and wait
nodes, so the control cannot invoke a Function. It also checks that the bound
function is json-transform with runtime python:3.12, no Knative service and no
stored revision, refusing before a start if any runtime is present. Publication requires the native
candidate to be accepted and the control flow to be refused with a reason.

`native-refused` starts the published candidate through the public executions
route and uses a 180-second deadline to wait for its terminal status and audit
record. It requires a native locator with this publication's cohort version and
an engine run ID in `flow_native_runs`. The run must end `Failed`: its only task
calls the existing json-transform, which has neither a native revision nor a
Knative service. The check snapshots the function's invoke audit IDs before the
start, then requires exactly one new `workspace.function.invoke` row for that
function. The row must identify the verified invoker service-account client
`sa-alpha-proof-invoker-<workspace id>`, have a subject, belong to the owning
workspace, and carry status `409` and code `FUNCTION_NOT_BUILT`.
The handler supplies tenant, workspace and resource ID from the trusted function
row; the audit writer records only the refusal's closed code list. An identity
refusal remains `ACTION_NOT_FOUND`, distinguishable in audit without changing
either public response.

Failures use fixed codes: `START_REFUSED`, `WRONG_BACKEND`, `WRONG_COHORT`,
`ENGINE_RUN_MISSING`, `NEVER_ENDED`, `UNEXPECTED_END`, `CALL_NEVER_ARRIVED`,
`REFUSED_FOR_IDENTITY`, `REFUSED_FOR_ANOTHER_REASON`, `MORE_THAN_ONE_CALL`, or
`CHECK_FAILED` for an unavailable check. The Job reports
`ALPHA_PROOF_FAILED:native-refused:<code>` and discards raw errors and bodies.
Temporal then completes the wait-only control. Move-back is attempted after
every failure, including preflight and native-refused; if publication did not
return a version, cleanup reads the current cohort version before removing
workspace membership.

This journey never selects a Function backend, deploys a revision, runs Python,
or reaches `requirePythonAlpha`. The Python non-production window opens on
2026-12-23 under owner matrix revision 7.
The seed remains unchanged and can still stop at `PYTHON_ALPHA_REFUSED` before
that date; rehearsal requires the already seeded and published flows.

The separate record contains `rehearsal: true`, the five passed steps, bounded
`nativeRefused` evidence (execution, engine run, cohort, failed status and audit
identity/status/code), and
`notTested: ["successful native run", "Function result", "proof"]`.
The flows evidence validator rejects rehearsal records, including records that
claim all proof steps passed. Verify the rehearsal Job log and record after
deployment. The existing `flows` and `python-functions` commands retain their
required steps and evidence.

No falcone-charts change is needed. Checked the existing
[alpha-proof Job template](https://github.com/gntik-ai/falcone-charts/blob/8e14e2affc6643b2a30f1d9fef2ee1c8b16f40df/charts/in-falcone/templates/alpha-proof.yaml):
it adds the `flows-rehearsal` journey and passes `run, flows-rehearsal` to the
runner with the flows environment. Merge this change, let argocd-image-updater
bring the image to falcone-staging, then have the administrator sync
falcone-staging. After deployment verify all five steps passed, including the
native failed run and its single 409 unbuilt-Function refusal audit. Roll back by
reverting this merge; there is no chart change to undo.

## Native-only installation journey

After the image is built and pinned, keep `TEMPORAL_ADDRESS` set while running
`run flows` and `run python-functions`: their behavior is unchanged. Removal of
Temporal and the charts Job for the following journey are separate charts work.
No cluster proof is claimed by this repository change.

Run `node scripts/alpha-proof.mjs run flows-native` after Temporal is removed.
It uses the same mounts, credentials, seeded fixture IDs, `falcone-staging` scope,
`alpha-functions` workspace and immutable evidence ConfigMap as `run flows`.
The runner accepts this journey without a charts change. Reserve the workspace
for the proof, with no concurrent invocations or cohort administration.

The journey runs these steps in order:

1. `preflight`: refuse if `TEMPORAL_ADDRESS` is set or any entry in the active
   cohort belongs to the proof workspace. Validate the seeded candidate and
   resolve Knative availability from installation configuration, never health.
2. `select-native`: select native for the seeded `json-transform` Function.
3. `warm-function`: invoke it until a successful native activation is recorded,
   before taking the activation baseline.
4. `native`: start the seeded candidate through the public execution route,
   without publishing a cohort. Require `Completed`, a native locator and
   `cohort_version = NULL`.
5. `activation`: require exactly one new successful Function activation.
6. `refused`: start the seeded parallel control through the public route. Require
   `422 NATIVE_DEFINITION_REJECTED` naming its parallel node and no new execution.
7. `list`: list without a backend selector and require the native execution.
   Verify the cohort record is unchanged.
8. `restore-selection`: restore the prior Function selection when Knative is
   available. If the installation declares Knative disabled, keep native selected
   and record that it is the only available backend in the evidence.

Evidence includes the completed engine run, null cohort version, activation ID,
control refusal node, listing result and Function selection disposition. It
explicitly excludes Temporal, cancel, retry, signals, triggers and the same
unqualified capabilities listed by `run flows`. It contains no credentials,
definitions, Function inputs or outputs. A failed step stores no success evidence.
`run flows`, `run flows-rehearsal` and `run python-functions` remain separate,
unchanged journeys. Roll back by reverting the implementation commit.
