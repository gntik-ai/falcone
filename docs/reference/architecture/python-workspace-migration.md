# Non-production Python workspace migration

Issue #2168 provides an operator command for the January 2027 alpha. It consumes
issue #2184's immutable owner allowance and preflight, #2167's deployed prebuilt
components and active bindings, and #2162's public synchronous invocation path.
It neither enables nor changes a language profile's status. This is
**non-production only, not security-qualified or production-qualified**.

## Prerequisites

Run from the installation's operator environment with its trusted configuration,
PostgreSQL access and private artifact-bucket access. The API and database must
refer to the same installation. Configure these existing installation settings:

- `FUNCTIONS_INSTALLATION_SCOPE=non-production`
- `FUNCTIONS_NATIVE_ALPHA=true`
- `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST`: explicit function IDs
- Private artifact storage and execution/signing settings described in
  [Python deployment](python-prebuilt-alpha.md) and
  [native invocation](functions-native-alpha.md)

Also configure `FUNCTIONS_MIGRATION_API_URL` as the installation's HTTPS public
API origin, and `NATIVE_WORKER_READINESS_URL` as its worker's HTTP(S) readiness
endpoint (HTTP 200 means ready). These are trusted operator configuration,
not tenant input. Redirects, embedded URL credentials and query strings are
refused. The worker readiness request carries no operator credential.

Supply `DATABASE_URL` and `FUNCTIONS_MIGRATION_OPERATOR_TOKEN` at run time through
the operator environment. Do not put credentials in arguments, reports, checked-in
configuration or shell history. The token must have verified platform-operator
(or platform-admin/superadmin) privileges bound to the named tenant and singular
workspace, plus permission to invoke those functions. Selection writes use the
existing authenticated operator API and generation compare-and-set; database
access alone does not authorize them.

Quiesce the workspace before running: pause incoming callers and wait for every
in-flight invocation to finish. `--idle-workspace` explicitly confirms this
precondition; it does not drain traffic. The command also rejects unfinished
activation records. Legacy synchronous invocations are persisted on completion,
so that database check alone cannot establish quiescence. Keep callers paused
until the command and its verification calls have finished.

The installation setting `FUNCTIONS_KNATIVE_AVAILABLE=false` declares that
Knative is absent. In this mode move-back verifies selection and generation only,
records `verification: selection-only`, and never invokes Knative. An absent
setting preserves legacy invocation verification; an HTTP error never implies
absence. When the setting is absent, migration reads `GET /v1/platform/runtime/knative`: only `mode: disabled` declares absence. Missing or unreadable status refuses move-back with `KNATIVE_AVAILABILITY_STATEMENT_REQUIRED` before mutation. The staging proof uses the same source and passes the resolved statement to migration.

Pass `--verification-input '{"items":[{"name":"a","qty":2}]}'` to verify
move and move-back with a workload's real input. The default remains `{}` for
compatibility; json-transform requires `items`. Inputs and outputs are excluded
from the migration report. Native verification retries at most three times within
180 seconds and records `warmup.attempts` and `warmup.durationMs`; exhaustion
fails verification and restores the previous Knative selection using CAS.

## Run and inspect

Start with a dry run, then move, preserving stdout as the JSON report:

```sh
node scripts/migrate-python-workspace.mjs \
  --tenant TENANT_ID --workspace WORKSPACE_ID --idle-workspace --dry-run

node scripts/migrate-python-workspace.mjs \
  --tenant TENANT_ID --workspace WORKSPACE_ID --idle-workspace

node scripts/migrate-python-workspace.mjs \
  --tenant TENANT_ID --workspace WORKSPACE_ID --idle-workspace --move-back
```

`--dry-run` also works with `--move-back`. No selection or invocation occurs in
a dry run. Exit status is zero when all rows are planned, verified or unchanged;
installation refusals, skipped ineligible functions and failed operations return
one. A partial move still produces a report for every function.

The installation gate checks the actual immutable owner matrix, the allowance
window, complete compiler image and toolchain pins, explicit non-production scope
and alpha switch. Owner `alphaEligible` with `COMPONENT_BYTES_MISSING` is expected:
the owner measured example is not shipped in this repository. This is not a claim
of `alphaReady`. The command checks each deployed function's actual bytes,
content-addressed build evidence, signature-file presence and identity, active
runtime manifest and worker readiness instead. It never builds or downloads a
component. The public invocation performs the existing worker execution and
signature-verification path; the command then checks the stored activation's
backend and success status.

The precheck parses Python with local `python3`, without executing tenant source.
Its conservative standard-library subset is listed in
`scripts/lib/python-alpha-source-check.py`. Third-party packages remain outside
the unqualified catalogue. Socket and unsupported/dynamic APIs report
`WASM-UNSUPPORTED-API`; subprocess reports `WASM-PROCESS-SPAWN`; native libraries
report `WASM-NATIVE-LIBRARY`; other imports report
`WASM-PACKAGE-NOT-IN-CATALOGUE`. Parsing failures refuse. This substitutes for the
MIG-01 classification report during the alpha; it is not security qualification.

An eligible function must have an active Python/Wasm revision matching its current
source digest, consistent compiler/build evidence and allow-list membership.
Absent components report `CURRENT_SOURCE_COMPONENT_MISSING`; changed source
reports `STALE_SOURCE_DIGEST`. These functions stay on Knative. Inconsistent or
unverifiable component build evidence blocks all planned moves before any write.
Source, entry point, active revision and known unfinished activations are checked
again under a function-row lock before selection. Concurrent source changes or
stale selection generations refuse the affected operation.

Each row reports before/after backend and generation, planned backend, activation ID, result
and stable diagnostic codes. Raw source, function output, URLs, credentials,
exception messages and logs are omitted. Failed native public verification returns
that selection to Knative using compare-and-set, without invoking a second time.
A concurrent selection change can prevent this return; inspect the reported state. A transport
failure re-reads selection where possible; null means that its final state could
not be confirmed. Operations are sequential. Re-running leaves already-selected
functions unchanged and does not invoke them again. There is no separate resume
state or automatic retry.

Only synchronous Python selection changes. Triggers, schedules, asynchronous
acceptance and redelivery are not migrated. Knative services and revisions are
retained. Move-back bypasses allowance-window, compiler, worker and allow-list
eligibility checks, including after eligibility withdrawal, but still requires
non-production scope, the alpha switch, Python runtime and idle functions.
Disabling the alpha switch immediately serves all functions through Knative;
turn it on again in non-production to clear stored selections with move-back.

## Verification

The adapter tests use generated signing keys, synthetic component headers and
HTTP doubles; they prove orchestration and storage boundaries, not Python
execution. The contract test accepts operator-supplied component/source files by
digest and visibly skips without them (see the Python deployment instructions).
No staging credentials or built components are included here.

On falcone-staging, dry-run the test workspace, inspect the passing Python rows,
move, retain the report and inspect the native activation results. Then move back
and inspect the Knative activations and new generations before unpausing callers.
