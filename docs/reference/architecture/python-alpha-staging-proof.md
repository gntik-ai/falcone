# Python alpha staging proof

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
