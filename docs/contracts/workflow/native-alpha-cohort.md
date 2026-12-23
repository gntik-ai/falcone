# Native alpha cohort administration

Use this alpha only on a non-production installation such as falcone-staging.
Deploy with `FLOWS_NATIVE_ALPHA=false` and an empty cohort. Install the native
engine and configure the existing `FLOWS_NATIVE_*` identity settings before
turning the switch on. Static `FLOWS_NATIVE_PLANS` no longer admits flows;
the active database cohort controls routing while `TEMPORAL_ADDRESS` is set. Keep native connection settings when
turning the switch off so previously accepted runs remain readable.

## Installations without Temporal

With `FLOWS_NATIVE_ALPHA=true` and `TEMPORAL_ADDRESS` unset or empty, a public
manual start outside the cohort admits the immutable published version being
started directly through the native definition API. The same applies when the
cohort names another version. Translation preserves only supported semantics;
unsupported definitions return `422 NATIVE_DEFINITION_REJECTED` naming the node,
and no execution starts. Engine unavailability returns
`503 WORKFLOW_BACKEND_UNAVAILABLE`; there is no fallback.

Scope and actor identity come from the verified caller. Request-body scope and
plan hashes do not authorize admission. The returned compiled plan hash pins the
start. Direct admission writes no cohort entry: its native execution locator has
`cohort_version = NULL`. An entry matching the requested version continues to use
its published cohort plan and cohort version. Concurrent starts can independently
accept the same published version.

Without Temporal, execution listing without a backend selector lists native
executions in the caller's tenant and workspace, including when alpha starts are
switched off and native connection settings are retained. An explicit selector retains its
existing behavior. With `TEMPORAL_ADDRESS` set, the cohort routing rules and
responses are unchanged. Cancel, retry, signals, schedules, triggers and the live
stream retain their existing behavior; this change adds no support for them.

## Operator-managed cohort

The executor's operator command reads a bearer assertion from standard input,
verifies it with the executor's configured JWT trust policy, and requires a
platform operator bound to the selected tenant and workspace. Never supply
identity selectors or compiled plans in the entries. Arguments are workspace
ID, expected active version (initially 0), reason, and zero or more
`flowId:publishedVersion` entries. Entries replace that workspace's membership;
other workspaces retain theirs. The result prints the new version and audit
record. Obtain the expected version from the previous command's output or the
latest `flow_native_cohort_versions` record using the metadata operator role.

```sh
node apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs \
  test-workspace 0 'Enable staging alpha' order:1
```

Pipe the verified operator assertion through stdin using your credential manager.
The command never writes it to disk. The command uses `CONTROL_DB_URL` for the metadata database (falling back to
`DATA_DB_URL`, `DB_URL`, `DATABASE_URL`, or standard PostgreSQL environment
variables) and the same TLS and JWT verification settings as the executor.

Before publishing, the command loads each immutable published definition from
the metadata database and submits it to the native engine via signed
`POST /definitions`. The request contains `tenantId`, `workspaceId`, `flowId`,
`version`, and `definition`. A 200 or 201 response must contain
`compiledPlanHash` (`sha256:` followed by 64 lowercase hexadecimal digits) and
may contain `flowRef`. A 422 response contains `unsupportedNode` (or `nodeId`);
the refusal identifies that node and leaves the cohort unchanged. Unavailable
or invalid responses never admit the definition. This definition API is an
alpha integration surface; the existing pinned run API remains unchanged.

Start through the public execution route and read the returned execution ID
through the public status route. Verify the locator backend is `native` and its
`cohort_version` matches the publication. To send that workspace back, publish
with no flow entries and the latest expected version:

```sh
node apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs \
  test-workspace 1 'Send staging workspace back to Temporal'
```

Later starts use Temporal. Existing native locators remain immutable and reads
continue to use native. Retrying an acknowledged HTTP start with the same
idempotency key replays the original receipt through the existing durable HTTP
reservation mechanism. Backend unavailability returns 503 without fallback.
Schedules, webhooks, and event triggers retain their Temporal start path.
Published cohort changes are append-only and require the prior active version;
stale concurrent changes fail with `COHORT_VERSION_CONFLICT`. A newly published
flow version must be accepted into the cohort before it can start natively.

A start requesting a newer, unaccepted version returns 422 with an instruction
to re-admit that published version using the cohort operator command. Publish
the updated cohort entry after definition acceptance to resume native starts.
