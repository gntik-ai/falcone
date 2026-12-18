# Native workflow backend alpha (#2163)

The single public dispatch seam is `runFlows()` in
`apps/control-plane-executor/src/runtime/server.mjs`: it calls
`flowExecutor.executeFlows(params)`. `createControlPlaneServer({ workflowBackend })`
passes the explicit dependency into that executor call. The Temporal adapter
forwards the original parameters to the existing dispatch unchanged;
`startExecution()` and `getExecution()` in `flow-executor.mjs` retain the existing
Temporal gateway calls. Definition writes, authorization and credential creation
keep their existing implementations.

## Non-production configuration

`FLOWS_NATIVE_ALPHA` defaults to off. With it unset or `false`, configuration does
not load a native signing key or create native routing tables, and every operation
uses Temporal. Deploy to falcone-staging with the switch off first and verify the
existing start/status journey. This alpha is not qualified for production; the
administrator's security qualification decision remains open.

To enable the native cohort on a non-production installation, set:

| Setting | Meaning |
| --- | --- |
| `FLOWS_NATIVE_ALPHA=true` | Makes the native adapter available |
| `FLOWS_NATIVE_URL` | Engine HTTPS origin; HTTP is allowed only on loopback for tests |
| `FLOWS_NATIVE_ISSUER` | Configured assertion issuer |
| `FLOWS_NATIVE_AUDIENCE` | Engine assertion audience |
| `FLOWS_NATIVE_CALLER` | Facade service subject |
| `FLOWS_NATIVE_KEY_ID` | Administrator-configured trusted signing key identifier |
| `FLOWS_NATIVE_PRIVATE_KEY_FILE` | Existing mounted Ed25519 PEM key file |
| `FLOWS_NATIVE_PLANS` | JSON array of administrator-owned published plan bindings |

Each plan binding supplies `tenantId`, `workspaceId`, `flowId`, numeric `version`
and `compiledPlanHash` (`sha256:` followed by 64 lowercase hexadecimal digits).
Optional `flowRef` supplies the engine's identifier when it differs from `flowId`.
The administrator must publish that exact plan in the engine before enabling the
binding. The array selects the cohort by verified tenant/workspace/flow; it never
accepts a binding from public request fields or headers. The existing definition
store still resolves the published version. Arbitrary native input is unsupported
by the pinned engine contract and is rejected before the engine call.

The engine must independently verify the signed EdDSA assertion against its
configured issuer, audience, caller and public key. Assertions carry only the
verified tenant, workspace and actor, expire after 60 seconds, and are never
persisted. Transport redirects are rejected. No credential material is committed
by this change. Public `/runs` and `/internal/runs` paths return 404 even when the
public server has an upstream proxy configured.

## Routing and scope

Native starts return the existing public receipt shape. Public execution IDs use
the structural `tenant:workspace:flow:native-UUID` form; the separate engine run ID
remains opaque. Enabled deployments persist their binding, scope, flow and version
in `flow_native_runs`, separately from the definition and credential stores.
Tenant deletion purges these routing records with the existing flow metadata.
Standalone adapter tests use an in-memory mapping. Missing or out-of-scope records
return 404 without calling the engine. Existing Temporal IDs continue to use
Temporal even when their flow enters the native cohort. Native IDs stay on their
recorded backend while the switch is on, including after cohort removal.

Native list, cancel, terminate, retry and signal are unsupported and use the
existing 400 `UNSUPPORTED_OPERATION` response. No new public terminate route is
introduced. Only start and get are implemented. The adapter does not add business
identifiers, public idempotency semantics, or automatic POST retries.

Both wire directions validate against the immutable `v1-alpha2` schema imported
in this directory. GET maps terminal outcomes before running state and retains
legacy null timestamps, input/result and empty history when the engine supplies
no corresponding data. Native output/error is not exposed. A failed GET never
starts a replacement run or falls back to Temporal. Retrying clients should use
bounded exponential backoff and jitter for the same GET. Ambiguous POST transport
failures are generic unavailable errors, never claims of non-commit.

Rollback disables `FLOWS_NATIVE_ALPHA` or reverts the change. Disabled deployments
perform no new native writes. If native traffic was enabled, retain its routing
records for subsequent re-enablement; disabling the switch does not cancel engine
runs or migrate them to Temporal.

## Review and validation

For the pull request, name `server.mjs:runFlows()` as the public dispatch seam and
`flow-executor.mjs:startExecution/getExecution` as the existing Temporal call sites.

`tests/unit/workflow-backend.test.mjs` and
`tests/contracts/workflow-backend.contract.test.mjs` run under `pnpm test:unit` and
`pnpm test:contracts`. They exercise the public server with a real HTTP stub engine,
pinned wire fixtures, signed verified identity, forged scope, verification refusal,
internal-route isolation, legacy gateway arguments, native status and unsupported
operations. The discovery regression forces each new suite to fail and asserts
the root command exits non-zero. PostgreSQL routing storage is tested in an
isolated disposable schema when `DATABASE_URL` is available.
