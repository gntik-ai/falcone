# Functions

A Function takes JSON input and returns a JSON value. Use it for a small piece of
application logic, on its own or from a [Flow](/guide/flows). Each call has a result
and logs. It does not keep application state between calls.

This guide covers Functions built from source on the native engine. Source builds
are a non-production beta. The administrator must enable them and name the users
who may build. The console lists the languages this installation offers.
Python, JavaScript, TypeScript, Go, Java and .NET (C#) have
[complete examples](/guide/function-examples). TypeScript types are removed, not checked.
Older Knative Functions use a different runtime; the
[end-to-end guide](/guide/developer-end-to-end) labels that path.

## Deploy and change a Function

In the console, choose a workspace, open **Functions**, and create a Function.
Choose its language, paste the source, and set its entry point. Use `main` for
Python, JavaScript, TypeScript and Java. Use `Main` for Go and .NET.
Set plain settings, secret names and allowed HTTPS hosts as needed. Deploy, then
watch the build status. A saved definition is not proof that its build succeeded.
Open the Function's deploy view to change its source or settings and deploy again.

Through the API, create with `POST /v1/functions/actions`. Send the same complete
definition to `PATCH /v1/functions/actions/<function-id>` to change it. Use tenant
credentials with write access to the workspace. IDs and names below are placeholders.

```json
{
  "tenantId": "<tenant-id>",
  "workspaceId": "<workspace-id>",
  "actionName": "<function-name>",
  "source": {
    "kind": "inline_code",
    "inlineCode": "export function main(params) { return {hello: params.name}; }",
    "entryFile": "index.js"
  },
  "execution": {
    "runtime": "nodejs:22",
    "entrypoint": "main",
    "environment": {},
    "secrets": [],
    "allowedHosts": [],
    "limits": {"timeoutMs": 30000, "memoryMb": 256}
  },
  "activationPolicy": {"mode": "workspace_default"}
}
```

Runtime IDs are `python:3.12`, `nodejs:22`, `typescript`, `go:1.26`, `java:21`
and `dotnet:10`. The deployment response includes a `resourceId` and, for a source
build, a `buildId`. Read `GET /v1/functions/actions/<function-id>/builds`.
Build states are `queued`, `building`, `preparing`, `succeeded` and `failed`.
A failed build includes a code, a message and sometimes a source line.

On a first deployment, the first call can wait about 20 seconds while the worker
prepares the version. This is an estimate, not a time limit. On an update, the
worker prepares the new version first. The old version answers meanwhile, even
if the new build fails. The route moves only after preparation succeeds. Check
the build status and `previousVersionServing` before testing an update. A later
worker restart or cache miss can also require preparation.

## Go back or delete

In **Versions**, choose an earlier version and roll back. This restores its source
and settings, including secret names and allowed hosts. Preparation still applies.
Read versions with `GET /v1/functions/actions/<function-id>/versions`, then send:

```http
POST /v1/functions/actions/<function-id>/rollback
Content-Type: application/json
Idempotency-Key: <request-id>

{"versionId":"<version-id>","reason":"Restore the earlier version"}
```

To delete, use the console's delete action and confirm it, or send
`DELETE /v1/functions/actions/<function-id>`. Follow a pending cleanup until it
ends. A Function awaiting cleanup cannot be redeployed. Deleting a Function also
ends its waiting calls.

## Call and wait for the result

Use the console's invoke view. Enter an object such as `{"name":"world"}` and
choose to wait for the result. The minimal example above returns `{"hello":"world"}`.
The input is the first argument of the entry point. Return JSON values only.

```http
POST /v1/functions/actions/<function-id>/invocations
Content-Type: application/json
Idempotency-Key: <request-id>

{"parameters":{"name":"world"},"responseMode":"wait_for_result"}
```

Omitting `responseMode` also waits. Keep the returned invocation/activation ID.
Read `GET /v1/functions/actions/<function-id>/activations` to find calls, then
`GET /v1/functions/actions/<function-id>/activations/<activation-id>/result`.
The waited invocation response has `status: "completed"` or `status: "failed"`.
The activation endpoint reports `succeeded` for a successful waited call and
`failed` for a failed waited call. A refused waited call has status `refused`.

The result endpoint reports `pending` while a background call is unfinished,
then `available` with the Function's JSON or error in `result`. It also reports
`available` for failed calls. Read success or failure from the activation endpoint,
not from the result endpoint. An accepted request is not yet a successful result.

## Call in the background

Choose the background option in the console, or send the invocation with
`"responseMode":"accepted"`. The service writes the call before returning HTTP
`202`, `status: "accepted"` and an `invocationId`. Poll the activation and its result.
The result endpoint reports `pending` until the call ends, then `available`.

Background activation states move through `accepted` and `running` to
`completed` for success or `failed` for failure. A call
that was never sent ends as `not_started`. A call that may have been sent without
a recorded answer ends as `result_unknown`; the service does not send it again.
Decide whether retrying is safe for the outside work your Function performs.

A call waits for capacity or version startup for at most 10 minutes. This waiting
is separate from its execution deadline. It runs the version it was accepted
with. A replaced version can cause the call to end without running. A workspace
has a default ceiling of 1,000 unfinished calls. Above it, the service returns
`429` with `Retry-After`. A call holds its place until it ends.

Use an `idempotency-key` header for retries. For 24 hours, the same key for the same
Function returns the first `invocationId`. Different input with that key gives
`409`. Waiting inputs are encrypted and removed when the call ends. Changing the
installation key that protects them ends calls still waiting as `not_started`.

## Logs and errors

Open a call in **Activations** to see its input metadata, result, duration and logs.
The API exposes the activation at
`GET /v1/functions/actions/<function-id>/activations/<activation-id>` and logs at
that address plus `/logs`. Access follows the workspace and activation policy.

Use `print`, `console.log`, Go's standard output, `System.out.println` or
`Console.WriteLine`. Output during module initialization is discarded. Call logs
are limited to 200 lines and 16 KiB, followed by `Further log output omitted`.
A thrown exception or returned Go error fails the call. The result is
`{"error":"The execution failed."}`. The activation has status `failed`, error type
`execution_failed` and `worker.detail.reason` of `handler_failed`. Open the call's
log for the cause: `handler error: <type>: <message>` (Go logs the error's text
without a type). The caller does not see that message; a Function that wants to
tell its caller something returns a normal value. User failures, timeouts,
platform failures and admission refusals have distinct outcomes. Keep
the worker error code when reporting a failure. Never log a secret.

## Settings and secrets

Plain settings go in `execution.environment`, for example `{"APP_LABEL":"example"}`.
They are compiled into the component and anyone holding it can read them.
Names use ASCII letters, digits and underscores, starting with a letter or
underscore. Names containing SECRET, PASSWORD, TOKEN, KEY or CREDENTIAL in any
case are refused. Values must be strings without NUL. The defaults and ceilings
are in the table below. Read them through `os.environ`, `process.env`, `os.Getenv`,
`System.getenv` or `Environment.GetEnvironmentVariable`.

Create secrets in the workspace's secret view first. In the Function, select the
names it may read, or set `execution.secrets` to `[{"name":"<secret-name>"}]`.
Use the helper shown in the examples to read by that name. Secret names must be
lower-case and start with a letter; digits, underscores and hyphens may follow.
Values stay out of source, settings and build artifacts. Reads happen during the
call. Missing permission gives `SECRET_DENIED`; a failed read gives
`SECRET_FAILED`. Admission can refuse the call with `SECRET_UNAVAILABLE` before
it runs. Secret output is redacted, but transformed values are not all covered.
Do not return secrets or rely on redaction to make logging them safe.

## Outside HTTPS calls

Outside calls work only where the installation allows them. Ask the administrator
which destinations are allowed. Set `execution.allowedHosts` to exact lower-case
DNS names, for example `["example.org"]`. No scheme, path, wildcard or port belongs
in this list. The installation's own domain, private addresses and IP literals
are refused. A host grant alone does not make an unavailable destination work.

Use `falcone.http(method, url, ...)` or the language's corresponding helper. The
Python response is a dict with `status`, `headers` and `body` keys. The
response body is bytes. Decode it as UTF-8 before parsing JSON text. Calls use
HTTPS on port 443, check public DNS answers and certificates, and never follow
redirects. Reserved headers include `Host`, `Connection`, `Content-Length`,
`Transfer-Encoding` and `Proxy-*`. Go, Java and .NET retain only the last value
for a repeated response header. The example uses `example.org`; its live response
can differ from the fixed test response.

## Date and time

Read the current date **inside the function**. In Python, JavaScript and
TypeScript, a value read outside the function when the module loads is zero:
1970-01-01. It will not become current when a call arrives. Go package variables
are initialized just before each invocation, but reading inside the function is
clearer. Local time is UTC. The worker's clock can be corrected forwards or
backwards. Monotonic time is for durations; its origin differs between workers.
Older components need rebuilding to gain the current clock. Clock reads count
against the host-call budget. Polling the clock in a loop can exhaust that budget.

## Limits

Installation settings and plans can lower effective limits. Values labelled
**default** can change. A request never overrides a worker ceiling. The lower of
the Function's budget, installation policy and worker ceiling applies.
The source names below identify the code used for this table. Worker sources
refer to falcone-serverless at `7714a6b4165906851058119b96972d2eea117f0c`.

| Limit | Value | Code source |
| --- | --- | --- |
| Computing time (fuel) | 2,000,000,000 fuel for each started second of the time limit, never less than the version's own build budget | `synchronous-native-invoke.mjs`: `FUEL_PER_SECOND` |
| Memory | Default 256 MiB; API accepts 64–512 MiB, effective native ceiling 256 MiB | `nativeFunctionSettings`, `FUNCTIONS_NATIVE_MAX_MEMORY_MB`; worker `limits::GUEST_MEMORY_BYTES` |
| Longest execution | Function default 60 seconds; API accepts 1–60 seconds; installation ceiling defaults to 60 seconds; worker ceiling defaults to 300 seconds | `nativeFunctionSettings`, `FUNCTIONS_NATIVE_MAX_TIMEOUT_MS`; worker `Config.max_wall_clock_ms` |
| Input and result | 1 MiB per direction, also shared with host buffers | Worker `limits::BUFFER_BYTES`, `Field::HostToGuestBytes`, `Field::GuestToHostBytes` |
| Calls at once | Default 1 per worker; background dispatch defaults to 32 per process and 4 per workspace | Worker `Config.concurrency`, `default_u32::<1>`; `function-background.mjs`: `MAX_IN_FLIGHT`, `MAX_IN_FLIGHT_PER_WORKSPACE` |
| Unfinished background calls | Default 1,000 per workspace | `MAX_WAITING_PER_WORKSPACE` |
| Background waiting | At most 10 minutes | `WAIT_LIMIT_MS` |
| Idempotency window | 24 hours | `IDEMPOTENCY_WINDOW_HOURS` |
| Allowed HTTPS hosts | 10 per Function | `normalizeFunctionHosts` (literal ceiling) |
| Outside calls | 20 per attempt | Worker `Host::call` call counter in `host/runtime.rs` (literal ceiling) |
| Outside buffers | 1 MiB aggregate request and response ceilings, per direction per attempt | Worker `limits::BUFFER_BYTES` |
| One outside call | At most 10 seconds or the remaining attempt deadline | Worker `host/runtime.rs`: `Duration::from_secs(10)` |
| Host calls | 1,024 plus 20 for HTTP and 16 for secrets when used | `maxHostCalls` |
| Plain settings | 32 names, 4 KiB per value, 16 KiB total values | `nativeFunctionSettings` (literal ceilings) |
| Named secrets | 16 | `MAX_FUNCTION_SECRETS` |
| Logs | 200 lines, 16 KiB per call | Builder wrappers in `worker/function-builder/README.md` |

The time limit decides how long a Function may compute. Fuel counts engine work,
not elapsed milliseconds, so the platform sets it from the time limit at every
call, also for versions deployed earlier. A Function that computes for
longer than allowed fails, normally when the time limit passes, or with
`fuel_exhausted` if its fuel runs out first. The outside buffer ceilings
are aggregate budgets, not a fresh 1 MiB allowance for each of the 20 requests.
Exceeding a buffer ceiling fails the attempt even if the Function catches the
helper error.

## What cannot run here

Do not add packages, extra source files, build hooks or container images. The
bundled standard library is the available library. Sleeping, timers, sockets,
files, process creation and running containers are unavailable. Use the HTTPS
helper for granted destinations. Use a Flow for durable waiting or multi-step
work. Nothing in a host grant opens ambient network access.

## Refusal codes

| Code | Meaning |
| --- | --- |
| `SOURCE_BUILD_DISABLED` | This installation does not allow this source build operation. |
| `SOURCE_BUILD_NOT_ALLOWED` | Your user is not among the installation's named builders. |
| `VALIDATION_ERROR` | A required field, entry point or setting value is invalid. |
| `SETTING_NOT_ALLOWED` | A plain setting has a forbidden name or form. |
| `SYNTAX_ERROR` | The builder could not parse or type-check the source. |
| `ENTRYPOINT_NOT_FOUND` | The declared function is missing or has the wrong form. |
| `IMPORT_NOT_AVAILABLE` | An imported module is unavailable in this language. |
| `UNSUPPORTED_IMPORTS` | The component asks for imports outside its language allowance. |
| `WASM-PACKAGE-NOT-IN-CATALOGUE` | A package is outside the supported catalogue. |
| `WASM-UNSUPPORTED-API` | The source uses an unavailable API. |
| `COMPONENT_TOO_LARGE` | The built component exceeds its allowed size. |
| `BUILD_TIMEOUT` | The builder reached its deadline. |
| `SUPERSEDED` | A newer deployment replaced this build. |
| `BUILDER_BUSY` | The builder has no capacity for this build yet. |
| `BUILDER_UNAVAILABLE` | The builder service is unavailable. |
| `BUILDER_LOST` | The builder stopped reporting before the build finished. |
| `SETTINGS_NOT_SUPPORTED` | The installed builder does not support plain settings. |
| `WASM-PROCESS-SPAWN` | The source tries to start a process. |
| `WASM-NATIVE-LIBRARY` | The source tries to use native code. |
| `BUILD_FAILED` | The builder could not produce an accepted component. |
| `HELPERS_NOT_SUPPORTED` | The installed builder is too old for this language's helper. |
| `POOL_FULL` | The prepared version cannot fit in the Functions pool. |
| `PREPARE_TIMEOUT` | No worker confirmed the update within the preparation deadline. |
| `DEFINITION_CHANGED` | The definition changed before its prepared version could activate. |
| `HTTP_EGRESS_DISABLED` | The installation has outside calls switched off. |
| `HTTP_EGRESS_MISCONFIGURED` | The installation lacks the required outside-call configuration. |
| `HTTP_HOST_NOT_ALLOWED` | A declared HTTPS host fails the destination rules. |
| `HTTP_NOT_SUPPORTED` | This Function is not a source build with HTTP support. |
| `HTTP_DENIED` | The runtime refused the destination or request. |
| `HTTP_TIMEOUT` | The outside call reached its deadline. |
| `HTTP_LIMIT` | The outside call exceeded a call or buffer budget. |
| `HTTP_FAILED` | The outside exchange failed. |
| `SECRETS_NOT_SUPPORTED` | This Function cannot use workspace secret helpers. |
| `SECRET_DENIED` | The running version has no grant for that secret name. |
| `SECRET_FAILED` | A permitted secret read failed. |
| `SECRET_UNAVAILABLE` | A required secret could not be read before execution. |
| `TOO_MANY_SECRETS` | The Function names more secrets than its limit. |
| `SECRET_NOT_FOUND` | A declared secret is missing from this workspace. |
| `SECRET_TOO_SHORT` | A declared value is too short for the redaction policy. |
| `SECRETS_BACKEND_DISABLED` | The installation has no workspace secrets backend. |
| `SECRET_RESOLVE_FAILED` | The service could not check a declared secret at deployment. |
| `FUNCTION_NOT_BUILT` | There is no built version to call yet. |
| `REVISION_STARTING` | The selected version is still starting. |
| `GW_REVISION_UNAVAILABLE` | The selected version is unavailable. |
| `GW_OCI_NOT_AUTHORIZED` | This workspace cannot execute this runtime mode. |
| `GW_ADMISSION_UNAVAILABLE` | The platform could not decide whether the call may run. |
| `NO_FUNCTIONS_POOL` | No Functions pool serves this workspace. |
| `NATIVE_WORKER_ENGINE_UNAVAILABLE` | No worker accepted the call during a pool update. Nothing ran; try the call again. |
| `busy` | The worker has no free execution slot. |
| `FUNCTION_QUEUE_FULL` | The workspace has reached its unfinished-call limit. |
| `IDEMPOTENCY_KEY_CONFLICT` | That key was already used with different input. |
| `INVOCATION_NOT_RECORDED` | The service could not save the call, so it was not accepted. |
| `FUNCTION_CLEANUP_PENDING` | Deletion cleanup must finish before redeployment. |

For call failures, also inspect the worker's reason, such as `fuel_exhausted`,
`memory_budget_exceeded`, `host_call_budget_exceeded`, `buffer_limit_exceeded`
or `handler_failed`. These describe execution failures rather than build refusals.
