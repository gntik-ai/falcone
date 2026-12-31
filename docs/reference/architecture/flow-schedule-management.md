# Flow schedule management API

Publishing a flow with a `cron` trigger installs its schedule in the executor. In a native-only
installation (`FLOWS_NATIVE_ALPHA=true`, `FLOWS_NATIVE_URL` configured, no `TEMPORAL_ADDRESS`),
`ensureSchema` creates `flow_schedules`, `flow_schedule_state` and
`flow_schedule_occurrences`. Publication writes schedule rows and the authoritative
`flow_definitions.published_version` in the same transaction. Removing triggers removes their
rows in that transaction. A delayed registry callback cannot restore an older schedule.
On initial upgrade, boot reconciles existing published cron versions under the same flow lock.
Hourly reconciliation runs after due work and ignores flows without cron triggers.
Native-only wiring enables schedules and platform-event listeners without Temporal. Public signed
webhooks also work natively; legacy webhook listeners retain their Temporal requirement.
Platform-event registrations are written in the publication transaction; native registry callbacks
only refresh consumer subscriptions. On upgrade, republish existing event-triggered flows with
missing registrations; boot does not backfill them. Publication starts at current topic offsets.

The schedule endpoints also pause and resume event-only flows. `flow_trigger_pause_state` preserves
the flow pause state across trigger replacements. Paused messages are skipped; resume captures
current topic offsets so messages accumulated during the pause never start a run.

Every executor pod runs the scheduler. Short transactions lock the flow and take due rows with
`FOR UPDATE SKIP LOCKED`; engine requests hold no database connection. An open start belongs to
the flow and stores its planned instant, exact request, idempotency key and credential hash.
Its `startBefore` is the earlier of the next cron time and planned time plus `catchupWindow`.
Retries send that request unchanged, including after a timeout or restart. The native engine
returns an accepted run even after the deadline, or `422 start_expired` if no run was accepted.
The executor then binds routing and the credential idempotently before settling the start.
The additive controls contract from engine pull request #476 (issue #475) defines this deadline and rejection.
The complete request is validated immediately before sending. Engines that refuse `startBefore` produce a lasting refusal; the field is never dropped.

While an accepted run is active, other planned times are recorded as `skipped`.
Each pass first resends the stored request to settle an open start. If it remains open,
every due time of every trigger of that flow is recorded as `skipped`, including older
outage times, and the next planned times move into the future. Skipped times never start later.
An expression or time zone change preserves that flow-level state. After an outage, earlier
times are recorded as `missed` only when no start remains open; only the latest time
within its deadline may start. An open start itself is `missed` when the engine reports expiry.
A transient send failure leaves the stored start open for retry. Preparation failures, including
quota denial, are retried until the deadline. A lasting refusal is
recorded with its code and the schedule proceeds. Failed preparation backs off for ten seconds
across executor pods. Credentials are created after definition acceptance and the stored
start reuses its credential on every resend. Expiry is reconciled on every pass even when
the next cron time is days away. Detailed outcomes remain in `flow_schedule_occurrences`. Hourly cleanup removes at most
1,000 outcomes older than 30 days, preserving the latest run shown by the routes. Deleted
flows are cleaned once they have no open start or active run.

Pause, replacement or deletion suspends sending an open request until its deadline. After that
the stored request must still be sent to recover any timely acceptance. A recovered run of a
deleted flow is cancelled; interrupted cancellation is retried until its terminal status is
confirmed. Resume schedules from the current time, excluding all paused times.

Cron expressions have five fields, with a fixed minimum interval of one minute. Native schedules
accept only `options.overlap: "skip"`. `options.timezone` is an IANA zone (default `UTC`). A missing
civil time during a forward daylight-saving transition runs at the next valid minute; a repeated
civil time runs once, at its first occurrence. `options.catchupWindow` is a positive duration such
as `5m`, defaults to `1m`, and is bounded to `1h`.

These existing routes are served by the executor with the same authorization as flow starts.
Native schedule rows use tenant/workspace RLS and explicitly scoped queries; foreign resources
return `404 SCHEDULE_NOT_FOUND`. Workspace and tenant purges include all three tables.
Installations using Temporal retain their existing Temporal schedule path.

## Schedule identity and tenant isolation

The API groups a flow’s cron triggers into one resource with id

```text
{tenantId}:{workspaceId}:{flowId}
```

(`scheduleIdFor`). Native storage has one row per cron trigger, keyed by tenant, workspace and flow. This composite API id preserves the isolation boundary. Every per-flow operation
derives the id from the **verified** identity's `tenantId` and the **verified identity `workspaceId`**
(the `x-workspace-id` the gateway injects from the credential, falling back to the path workspace) —
after the request gate has already validated that the workspace belongs to the caller's tenant
(`CROSS_TENANT_VIOLATION` 403 otherwise), exactly as for the rest of the Flows API. The system never
trusts a tenant or workspace from the request body.

Because the id is built from the verified tenant and the validated workspace, a request that
references **another tenant's or workspace's flow** resolves to a schedule id that does not exist:
Temporal raises `ScheduleNotFoundError`, which the executor maps to **`404 SCHEDULE_NOT_FOUND`**. The
response does **not** reveal whether the foreign schedule exists, and the path never returns a `500`.
The list operation enforces the same boundary by returning **only** schedules whose id begins with
the caller's `{tenantId}:{workspaceId}:` prefix, even though Temporal's listing spans the whole
`falcone-flows` namespace.

## Role authorization on flow-definition writes

Authoring a flow definition is a **privileged structural write**: a flow definition is executable
workflow DSL whose activities reach the workspace's data, storage, functions, and BYOK LLM. The flow
executor therefore authorizes the **definition-write** operations by the caller's **role**, not by
tenant/workspace membership alone (issue #760). A request must carry a write-capable tenant/workspace
role; a read-only or otherwise non-write role is rejected with **`403 FORBIDDEN`** and **nothing is
persisted** (the definition/version store is never written), on every workspace and every stage
including production.

Write-capable roles (the same set the executor enforces for API-key management, #624):

```text
tenant_owner · tenant_admin · workspace_owner · workspace_admin · platform_admin · superadmin
```

The gate covers exactly the four definition-mutating operations:

| Method | Path | Operation |
| --- | --- | --- |
| POST | `/v1/flows/workspaces/{workspaceId}/flows` | create a draft definition |
| PATCH | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}` | update a draft definition |
| DELETE | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}` | delete a definition |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/versions` | publish a version |

A read-only `tenant_viewer`, any other non-write role such as `tenant_developer`, an API-key/dbRole
identity, or a JWT/trusted-header identity with missing or empty roles receives `403 FORBIDDEN` on
each of these and creates/updates/deletes/publishes nothing. **Not** gated by this role check: the
execution-lifecycle operations (start / cancel / retry / signal a run, and list/get executions), the
read operations (list/get a definition or version, the task-type catalog), and the read-only
`POST .../validate` check — those keep their existing identity-derived authorization (cancel/retry
additionally enforce cross-tenant run ownership).

On the kind install the APISIX gateway forwards the caller's Bearer JWT to the executor and **strips**
`x-actor-roles`, so the executor is the sole auth authority on `/v1/flows/*`: it verifies the JWT and
reads the roles from the verified token (`realm_access.roles`). The role gate is evaluated **after**
the cross-tenant ownership check (`CROSS_TENANT_VIOLATION`, see above), which takes precedence — so a
cross-tenant caller is still denied first (no existence or role leak), and a within-tenant non-write
caller gets the `403`. The web console routes flow create/update/publish through its Flows API client
and surfaces this `403` as an inline error; proactively hiding or disabling "New flow" for non-write
roles is a separate, additive UX enhancement and is not required for the server-side guarantee.

## Endpoints

All routes are workspace-scoped and use the same identity-derived authorization as the rest of the
Flows API (an authenticated tenant principal; the path workspace must belong to the caller's tenant).
Definition-write routes additionally require a write-capable role — see "Role authorization on
flow-definition writes" above.

| Method | Path | Purpose | Success |
| --- | --- | --- | --- |
| GET | `/v1/flows/workspaces/{workspaceId}/schedules` | List the cron schedules of the workspace's flows. | `200` |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule` | Get a single flow's schedule. | `200` (`404 SCHEDULE_NOT_FOUND` if the flow has no cron schedule) |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/pause` | Pause the schedule (stops firing). | `200`, `paused: true` |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/resume` | Resume a paused schedule. | `200`, `paused: false` |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/trigger` | Request an immediate ad-hoc run. | `202` |

Pause and resume are **idempotent** — pausing an already-paused schedule still returns `200` with
`paused: true`. Neither deletes the flow definition or the schedule. Triggering requests one
immediate run and does not change the recurring cron cadence.

## Response shape

Each schedule is normalized to a small, stable resource. Raw Temporal internals (proto payloads, the
SDK `raw` field) are never exposed; timestamps are ISO-8601 strings.

```json
{
  "scheduleId": "acme:proj-prod:flow-7f3a",
  "flowId": "flow-7f3a",
  "workspaceId": "proj-prod",
  "paused": false,
  "note": null,
  "cron": ["*/5 * * * *"],
  "nextActionTimes": ["2026-06-22T12:00:00.000Z"],
  "recentActions": [
    { "scheduledAt": "2026-06-22T11:55:00.000Z", "takenAt": "2026-06-22T11:55:00.000Z", "workflowId": "acme:proj-prod:flow-7f3a-..." }
  ]
}
```

- `paused` reflects stored schedule state. Native schedules expose five planned times, including
  while paused; resume recalculates those times. Temporal retains its existing paused response.
- `cron` carries the schedule's cron expression(s), sourced from the **authoritative published flow
  definition** (the cron string the tenant published), not echoed back from Temporal. Temporal
  compiles a cron expression into structured calendars internally and OMITS it from a schedule
  `describe`/`list`, so reading it back from Temporal would always be empty; reading it from the
  stored definition round-trips the tenant's own value. (It is `[]` only for a schedule whose flow
  has no resolvable published cron trigger.) Use `nextActionTimes` for the next scheduled fire times.
- `nextActionTimes` lists the next five native planned times.
- Native responses also include `lastResult`, `lastRunId` and `lastPlannedAt` (initially `null`).
  `lastResult` is `started`, `skipped`, `missed`, or a lasting refusal code. `lastRunId` remains
  the most recently accepted scheduled run even when a later planned time was skipped.
- `recentActions` (when present) lists the most recent started actions (including manual triggers),
  trimmed to `scheduledAt` / `takenAt` / `workflowId`.

The list endpoint returns `{ "items": [ <schedule>, ... ] }` using the same normalized shape per
entry.

`POST .../schedule/trigger` returns a small acknowledgement rather than a schedule resource:

```json
{ "status": "triggered", "scheduleId": "acme:proj-prod:flow-7f3a" }
```

## Examples

Pause a noisy scheduled flow, confirm it is paused, then resume it (the flow definition is never
deleted):

```bash
# Pause -> 200, paused: true
curl -sS -X POST \
  -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/flows/workspaces/proj-prod/flows/flow-7f3a/schedule/pause"

# Inspect -> paused: true (native responses retain five planned times)
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/flows/workspaces/proj-prod/flows/flow-7f3a/schedule"

# Resume -> 200, paused: false
curl -sS -X POST \
  -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/flows/workspaces/proj-prod/flows/flow-7f3a/schedule/resume"
```

List every schedule in a workspace (already filtered to the caller's tenant/workspace prefix):

```bash
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/flows/workspaces/proj-prod/schedules"
```

Request an immediate ad-hoc run:

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/flows/workspaces/proj-prod/flows/flow-7f3a/schedule/trigger"
# -> 202 { "status": "triggered", "scheduleId": "acme:proj-prod:flow-7f3a" }
```

## Errors

| Status | Code | When |
| --- | --- | --- |
| `404` | `SCHEDULE_NOT_FOUND` | The flow has no cron schedule, the flow does not exist, OR the flow/workspace belongs to another tenant (no existence leak). |
| `403` | `CROSS_TENANT_VIOLATION` | The path workspace does not belong to the caller's tenant (enforced by the request gate before the handler runs). |
| `401` | `UNAUTHENTICATED` | No verified tenant identity. |
| `501` | `FLOW_SCHEDULING_DISABLED` | The flow trigger plane (and therefore the schedule gateway) is not wired in this deployment. |

## Schedule ownership epoch contract

The schedule portion of `ctr-admission-ownership-epoch` is defined by the pure
`apps/control-plane-executor/src/runtime/schedule-ownership-epoch.mjs` module.
It has no callers yet and does not change the schedule API above.

### Contract fields

| Field | Meaning |
| --- | --- |
| tenantId | Tenant identity. |
| workspaceId | Workspace identity. |
| scheduleId | Schedule identity. |
| owningBackend | Backend currently owning admission. |
| targetBackend | Backend selected for the handover. |
| epoch | Monotonically increasing ownership generation. |
| handoverState | Current contract state. |
| handoverBoundary | Occurrence boundary supplied by the orchestrator. |
| actor | Actor identity only; no credential material. |
| reason | Reason for the handover. |

### Contract states

| State | Meaning |
| --- | --- |
| active | Initial owner admits occurrences. |
| admission_paused | Old admission is paused. |
| fenced | Stale owners are fenced. |
| reconciling | Occurrences are being reconciled. |
| enabled | New owner admits occurrences. |

### Contract errors

| Error | Meaning |
| --- | --- |
| STALE_EPOCH | Supplied epoch differs from the current epoch. |
| FORBIDDEN_TRANSITION | State pair is not allowed, or pause has no target backend. |
| CONCURRENT_HANDOVER | Pause requested during an unfinished handover. |
| STALE_OWNER | Backend is not the current owner. |
| ADMISSION_PAUSED | Current state does not allow admission. |

### Contract transitions

| From | To | Step |
| --- | --- | --- |
| active | admission_paused | pause |
| enabled | admission_paused | pause |
| admission_paused | fenced | fence |
| fenced | reconciling | reconcile |
| reconciling | enabled | enable |

These are the only transitions, following ADR-0010's pause, fence, reconcile,
and enable sequence. `transition(record, expectedEpoch, target)` takes a target
object with `handoverState` and, for pause, a required `targetBackend`. It returns
`{ ok: true, record: nextRecord }` or `{ ok: false, error: code }`, without
mutating the input. Epoch comparison comes first, then concurrent handover
checking, then transition validation. Pause increments the epoch exactly once and
sets the target backend. Enable copies the target backend to the owning backend.
Other fields are preserved. Durable compare-and-set storage and engine operations
belong to later work; this module only computes the candidate record.

`admit(record, backend, epoch)` returns `{ ok: true }` only for the current owner
at the current epoch in `active` or `enabled`. Failure returns the same error
shape as transition, checking epoch, then owner, then admission state.

Rollback (ADR-0010) starts a new handover from `enabled` to the previous backend,
using the same four steps and a higher epoch. No field transfers native runs;
existing runs stay on their original engine. Trigger registration, persistence,
tenancy enforcement, credentials, and admission-path wiring are outside this module.

The schedule read includes a `starts` list with each published trigger's identity,
state, next times and last execution. Repeated cron expressions retain their
publisher-assigned ordinal IDs. Paused schedules return empty `nextActionTimes`.
The preview accepts `previewCron` and `timezone` and returns the next five times.
Last execution pointers live in `flow_trigger_last_runs`; execution cleanup leaves
this table intact. Pause and Resume affect all schedules and events of the flow.
