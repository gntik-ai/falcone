# Flows (Workflow Engine)

**Flows** let a tenant automate multi-step backend logic — query the database, call a
function, publish an event, wait for a human approval, branch on a condition — as a single
**durable** workflow. A flow survives worker crashes and restarts: its state lives in the
platform's durable execution engine, not in a process. You author a flow as a small **YAML
DSL** (or visually on a canvas), publish an immutable **version**, and run it manually or from a
**trigger** (schedule, webhook, or platform event).

This page is the developer/tenant guide. For the complete DSL spec with a valid YAML example of
every node type, task type and trigger see the
[Workflow DSL Reference](/architecture/workflow-dsl-reference); for how it works internally see
[Flows Architecture](/architecture/flows); for deploy/operate see the
[Flows Runbook](/architecture/flows-runbook).

::: tip Status — Preview
Flows runs on the native engine and is **Preview** under the platform's
[not-production-ready](/) posture. It requires the native engine and flow workers to be deployed;
unsupported DSL constructs are rejected at validation or publication.
:::

## Before using the API examples

Ask your operator for the console and identity hostnames, your tenant ID (also the realm),
tenant slug, workspace ID, and a tenant account allowed to manage and run flows. Replace the
placeholders with those values. Use the console hostname for `/v1/...`; the operator must have
configured issuer trust for the identity hostname (see [Installation](/guide/installation)).

```bash
export API="https://<console hostname>"
export IAM="https://<identity hostname>"
export TENANT_ID="<tenant ID and realm>"
export TENANT_SLUG="<tenant slug>"
export WS="<workspace ID>"
export USERNAME="<tenant username>"
export PASSWORD="<tenant user password>"
```

Get a tenant token with the tenant's public app client:

```bash
export TOKEN="$(curl -sS -X POST "$IAM/realms/${TENANT_ID}/protocol/openid-connect/token" \
  -H 'content-type: application/x-www-form-urlencoded' \
  -d grant_type=password -d client_id="${TENANT_SLUG}-app" \
  -d username="$USERNAME" --data-urlencode "password=${PASSWORD}" \
  -d scope=openid | jq -r .access_token)"
```

Prepare the authorization header:

```bash
export H="authorization: Bearer $TOKEN"
```

The run and approval examples below use an existing published flow and a waiting execution.
Copy their IDs from the console (or the create/run responses) before using those examples:

```bash
export FLOW="<flow ID>"
export EXEC="<execution ID>"
```

## Where flows live

Everything is scoped to a **workspace** inside your tenant. The API family is rooted at
`/v1/flows/workspaces/{workspaceId}/…` (`deploy/gateway-config/public-route-catalog.json`).
Authoring/management routes are `structural_admin`; running and observing executions are
`data_access`. As with every other capability, the tenant is derived from your verified
credential — never from a client-supplied header.

| Action | Method & path | Privilege |
| --- | --- | --- |
| List task types | `GET .../task-types` | `structural_admin` |
| Create / list flows | `POST` / `GET .../flows` | `structural_admin` |
| Get / update / delete a flow | `GET` / `PATCH` / `DELETE .../flows/{flowId}` | `structural_admin` |
| Validate a draft | `POST .../flows/{flowId}/validate` | `structural_admin` |
| Publish / list / get versions | `POST` / `GET .../flows/{flowId}/versions[/{version}]` | `structural_admin` |
| Start / list / get executions | `POST` / `GET .../flows/{flowId}/executions[/{executionId}]` | `data_access` |
| Cancel / retry an execution | `POST .../executions/{executionId}/cancellations` · `…/retries` | `data_access` |
| Send a signal (e.g. approval) | `POST .../executions/{executionId}/signals/{signalName}` | `data_access` |
| Live run events (SSE) | `GET .../executions/{executionId}/events` | `data_access` |
| Public webhook delivery | `POST /v1/flow-hooks/{hookId}` | HMAC signature |
| Manage webhook addresses | `GET .../flows/{flowId}/webhooks` · `POST …/{hookId}/pause` · `…/resume` · `…/rotate-secret` | `data_access` |

## Designing on the canvas

The console flow **designer** (`apps/web-console-next/src/pages/consoleFlowDesigner.tsx`,
`components/flows/**`) is a node graph. Drag node types from the **palette** (populated from the
`GET .../task-types` catalog), connect them, and fill each node's property panel. The designer
distinguishes the seven node types — `sequence`, `parallel`, `task`, `branch`, `wait`,
`approval`, `sub-flow` — and renders task inputs from the catalog schema, so a `db.query` task
shows the engine/operation/table fields and an `http.request` task shows the URL/method fields.

The canvas position/layout of each node is stored under a free-form `canvasMetadata` block in the
definition. It **round-trips verbatim and is ignored for execution** — moving a node never changes
behaviour (`flow-definition.json` `canvasMetadata`).

## YAML editing with schema autocomplete

A flow is, at heart, a YAML document. The console's **YAML editor**
(`components/flows/FlowYamlEditor.tsx`, Monaco + `monaco-yaml`) gives you schema-driven
autocomplete and on-the-fly validation: every keystroke runs the same `FLW-E…` semantic rules
the server enforces, anchoring each diagnostic to the offending line, and the **Save** button is
disabled while the document is invalid.

> [!NOTE]
> **Comment policy.** While you edit YAML directly, your comments stay in the editor buffer for
> that session. But the canvas works from the *structured* definition: the moment a flow
> round-trips **YAML → canvas → YAML** (e.g. you switch to the designer and back), comments are
> **discarded** and keys are re-emitted in a canonical, deterministic order with `canvasMetadata`
> always last (`apps/web-console-next/src/pages/consoleFlowDesigner/yaml-serialiser.ts`). Keep anything you must
> preserve inside fields (`description`, node `name`), not in `#` comments.

## The flow document

A flow document has a fixed shape (schema: `packages/internal-contracts/src/flow-definition.json`,
`apiVersion: v1.0`):

| Field | Required | Purpose |
| --- | --- | --- |
| `apiVersion` | yes | DSL version — `v1.0` |
| `name` | yes | Human name |
| `description` | no | Free text |
| `inputs` | no | Typed input parameters: `{ <name>: { type, required?, default?, description? } }` (`type` ∈ `string`/`number`/`boolean`/`object`/`array`) |
| `triggers` | no | Cron / webhook / platform-event declarations (below) |
| `nodes` | yes (≥1) | The node graph — the **first node is the entry point** |
| `canvasMetadata` | no | Editor layout; ignored for execution |

### Node types

| `type` | Required fields | Behaviour |
| --- | --- | --- |
| `sequence` | `steps[]` | Run each listed node id in order, then go to `next` |
| `parallel` | `branches[]` (≥2) | Run all branch node ids concurrently, then go to `next` |
| `task` | `taskType` | Run a catalog activity (below); store its output; go to `next` |
| `branch` | `arms[]` | Evaluate each arm's `when` (CEL) in order; route to the first truthy arm's `next`, else `default` |
| `wait` | `duration` | Durable timer for an ISO-8601 duration, then `next` |
| `approval` | — | Block until a human approval signal (optionally `timeout`), then `next` |
| `sub-flow` | `flowId`, `flowVersion` | Run another published flow as a child, then `next` |

Every node has a unique `id` (your stable handle — it is also how the node shows up in
monitoring). A `branch` needs **at least two arms, or one arm plus a `default`**.

## Task-type reference

Task nodes invoke first-party **activities**. The catalog is fixed
(`apps/workflow-worker/src/activities/`); each task's input/output schema below is the
authoritative contract the palette and validator use.

### `db.query` — relational / document query

Runs a PostgreSQL or MongoDB data operation **as your tenant**, under the same RLS / workspace
scoping as the data API.

- **Input:** `engine` (`postgres`|`mongo`, required), `operation` (required), plus
  `databaseName`, `schemaName`, `tableName` / `collectionName`, `rowId` / `documentId`, `filter`,
  `values` / `payload`, `page`.
- **Output:** `{ status: "success", result }`.

MongoDB queries support literal operations `list`, `get`, `insert`, `update`,
`replace` and `delete`, with document API fields and answers. Filters and documents
can contain expressions; the verified run fixes the tenant and workspace. Inserts
without `_id` get a stable id per run, step and loop item. Reads, replacements,
deletions and `$set`/`$unset` updates can retry; upserts need a fixed `documentId`.
Other updates fail with `MONGO_OUTCOME_UNKNOWN` after an uncertain outcome.
These steps require a configured document database.

### `storage.put` — upload an object

- **Input:** `bucketId`, `objectKey`, `body` (base64), `contentType?` (all but `contentType` required).
- **Output:** `{ status: "success", objectKey, etag }`.

### `storage.get` — download an object

- **Input:** `bucketId`, `objectKey` (required).
- **Output:** `{ status: "success", objectKey, body (base64), contentType }`.

### `functions.invoke` — call a serverless function

- **Input:** `actionId` (required), `params?`.
- **Output:** `{ status: "success", activationId, result }`.

### `events.publish` — publish to the event bus

- **Input:** `topic`, `messages[]` (`{ key?, value }`) (required). The topic is scoped to your
  workspace; an empty `messages` array fails immediately.
- **Output:** `{ status: "success", topic, published }`.

### `http.request` — outbound HTTP/HTTPS

Calls a caller-supplied URL with an **SSRF guard** (it resolves and pins the target IP and blocks
internal addresses, so a flow cannot be used to reach cluster-internal services). It never
forwards your platform credentials and strips `authorization`/`cookie`/`x-api-key` headers.

- **Input:** `url` (required), `method?`, `headers?`, `body?`, `timeoutMs?` (≤30000),
  `maxResponseBytes?` (≤10 MiB).
- **Output:** `{ status: "success", httpStatus, body, headers }`.

### `email.send` — send email

Sends one plain-text message through the mail server configured for the installation
(Beta, non-production; native workflow worker only). Where no mail server is configured the step
is not available, and it never silently succeeds.

- **Input:** `to` (required, 1–20 addresses), `subject` (required, ≤300 characters, no line
  breaks), `body?` (plain text, ≤256 KiB). `from` is refused: the sender is set by the platform.
- **Output:** `{ status: "success", messageId }`.

A message is never sent twice: when it is unclear whether the server accepted it, the step fails
without a retry.

> [!IMPORTANT]
> **Payload limits.** Each activity's serialized input and output are capped at **2 MiB**;
> exceeding either fails the task with `PAYLOAD_TOO_LARGE` (non-retryable). Keep task inputs and
> outputs small — pass identifiers, not large blobs.

## CEL expressions

`branch` arm conditions (`when`) are **CEL** (Common Expression Language) boolean expressions,
evaluated against the run's accumulated state. After a task runs, its output is stored in state
under the **task's node id**, so a downstream branch can read it:

```yaml
- id: decide
  type: branch
  arms:
    - when: 'checkStock.status == "success" && amount > 1000'
      next: approveLarge
  default: notify
```

Here `checkStock` is the id of an upstream task and `amount` is a declared flow input.

> [!WARNING]
> CEL has two rules that trip people up, both enforced by the validator (`FLW-E005`):
> - **Identifiers cannot contain hyphens.** A node referenced in an expression must have a
>   CEL-safe id (`checkStock`, not `check-stock`), because the expression reads its output by id.
> - **Use function-call form, not method form** — `size(x) > 0`, **not** `x.size() > 0`.
>
> Useful built-ins: `has(x.field)`, `size(list)`, comparison/logical operators (`==`, `!=`,
> `>`, `&&`, `||`), `x != null`.

## Retry policies

Any `task` node may carry a `retryPolicy`. The fields map directly onto the engine's activity
retry/timeout options:

| DSL field | Meaning |
| --- | --- |
| `maxAttempts` | Maximum attempts (≥1) |
| `backoffCoefficient` | Exponential backoff multiplier (≥1) |
| `initialInterval` | ISO-8601 duration for the first retry wait (e.g. `PT1S`) |
| `maximumInterval` | ISO-8601 cap on the retry wait (e.g. `PT30S`) |
| `nonRetryableErrors[]` | Error codes that must **not** be retried |
| `timeouts.startToClose` / `scheduleToClose` / `heartbeat` | Per-attempt timeouts |

Activities classify their own failures: deterministic problems (auth, schema, validation, SSRF
block, payload too large) are **non-retryable** and stop immediately; transient ones (network,
timeout, HTTP 429/502/503/504, broker unavailable) are **retryable** and honour your backoff.
Listing a code in `nonRetryableErrors` forces it to stop even if it would otherwise retry.

## Triggers

Declare triggers in the document's `triggers[]`. They become live when you **publish** a version.

### Cron

```yaml
triggers:
  - kind: cron
    schedule: "0 * * * *"   # POSIX cron, 5 fields for native schedules (validated by FLW-E007)
```

The platform creates a durable schedule scoped to your workspace; the default overlap policy is
**skip** (no overlapping runs) with a 1-minute catch-up window.

### Webhook (with HMAC signing)

```yaml
triggers:
  - kind: webhook
    path: orders-created
```

Publishing a flow returns `triggers.webhooks[]` with a random public `address` and a
per-trigger `secret`, shown once. When a separate trigger registry is configured, public-hook
disclosures are in `triggers.publicWebhooks[]`;
`triggers.webhooks[]` retains the separate legacy route secrets, refreshed on each publication,
for the authenticated `POST /v1/flows/workspaces/{workspaceId}/triggers/webhooks/{triggerId}` route.
That legacy route continues to use `x-platform-webhook-signature: sha256=<hex>`,
with the HMAC computed over the raw body without a timestamp prefix. Save each route's secret securely. The public address and its secret stay the same
across published versions; removing the trigger or flow removes the address.

Send `POST /v1/flow-hooks/{hookId}` from outside Falcone without a sign-in. Tenant, workspace,
and flow are resolved from the stored hook; caller-supplied identity headers cannot change them.
Use `Content-Type: application/json` and a JSON object matching the flow's declared `inputs`,
with at most **256 KiB** of raw request bytes. Include these headers:

- `x-falcone-timestamp`: Unix time in seconds, within five minutes of Falcone's clock.
- `x-falcone-signature`: hexadecimal `HMAC-SHA256(secret, timestamp + "." + rawBody)`.
  Sign the exact bytes sent, including whitespace and Unicode encoding.
- `x-falcone-delivery`: optional delivery identifier, 1–128 characters. Reusing an identifier
  returns the same run for 30 days on the same address. Different addresses have independent identifiers. Without it, Falcone uses `SHA-256(timestamp + "." + rawBody)`.

An accepted delivery returns **`202 {"executionId":"…"}`**. Unknown addresses, paused hooks,
and incorrect or expired signatures all return the same **401**. Invalid JSON, content type,
size or inputs returns **400** without starting. Starts share manual-start quotas, owner
credentials and audit, with `triggerType: webhook`. Each hook allows at most 60 accepted starts
per minute; a source IP address allows 30 refused attempts per minute. **429** includes `Retry-After`.
Retries of accepted deliveries do not consume another start. Preserve the delivery identifier
when retrying after an uncertain response. Accepted payloads are erased from the delivery table
immediately; accepted replay records expire after 30 days and are pruned hourly (also on the
next delivery to that hook). Uncertain starts can recover using their prepared request for up to 24 hours from preparation,
without extending this deadline on retries, so recovery cannot reuse an expired credential.
Expired rows and their inputs are pruned hourly and before the next delivery to the hook. Definite engine
refusals erase the delivery row and its input immediately. Use fresh identifiers for new
deliveries; the engine may retain idempotency bindings longer than the replay window.
Each pod admits at most 32 authenticated deliveries, with two concurrent starts and a 30-second
waiting limit; saturation returns **429** with `Retry-After`. Unauthenticated refusals do not
replace the owner's latest authenticated delivery result.

People allowed to run flows can manage hooks through authenticated routes under
`/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks`:

| Method | Suffix | Result |
| --- | --- | --- |
| GET | collection | Addresses, pause state, latest delivery and result |
| GET | `/{hookId}` | One hook's address and latest result |
| POST | `/{hookId}/pause` | Stop accepting deliveries |
| POST | `/{hookId}/resume` | Accept deliveries again |
| POST | `/{hookId}/rotate-secret` | Show a new secret once; previous secrets remain valid for ten minutes |

Only the public delivery route skips sign-in. Management routes and all other Flow routes keep
their existing authentication and workspace checks. Secrets and request bodies are excluded
from logs and audit events.

### Platform event

```yaml
triggers:
  - kind: platform-event
    topic: beta-events
    filter:
      kind: order.created
      paid: true
```

`topic` names an existing Events topic in the same workspace; `eventType` is its legacy alias.
Publication refuses foreign, physical and internal topics. An optional `filter` matches at most
five top-level JSON fields exactly, including their types. Omit it to match every message.
Executors use one Kafka consumer group per installation
(`FLOW_TRIGGER_CONSUMER_GROUP`, default `flows-trigger-consumer`). Native triggers remain in
Falcone; no trigger is registered in the workflow engine. Registration changes are discovered
every ten seconds without restarting. Keep the group name identical across executor replicas.

Publication records each partition's next offset. Older messages never start the flow, even if
another trigger already consumes that topic. Each matching message starts at most one run per
trigger, using the trigger, topic, partition and offset as its idempotency identity. The input is:

```json
{
  "event": {
    "topic": "evt.Beta.beta-events",
    "key": "order-1",
    "headers": {},
    "value": { "kind": "order.created", "paid": true },
    "timestamp": "1798588800000"
  }
}
```

Falcone declares the optional `event` object input in the definition sent to the native engine;
the stored definition stays as written. Read message fields with `${input.event.value.<field>}`.
An author-declared `event` input must have type `object`. Other required inputs must have defaults
so a message can start the flow. Republish event flows published before this fix.

`value` is parsed JSON, or text when it is not JSON. Missing keys and timestamps are `null`;
Kafka headers become strings (repeated headers become arrays). Both the raw value and the complete
serialized JSON input must fit within 256 KiB, including the envelope, headers and JSON escaping.
Larger inputs are refused and recorded as `EVENT_TOO_LARGE`.

Starts use the manual admission path: quotas, an execution credential and audit with
`triggerType: platform_event`. Transient failures retry with growing pauses for up to ten minutes,
then record `missed`. A partition is acknowledged only after each matching trigger has a durable
accepted or permanent refusal result. Other workspace partitions continue during retries.
At most sixty starts per minute are admitted per trigger across all replicas; excess messages
wait in Kafka and are retried, rather than discarded.

Pause and resume use the existing flow schedule endpoints, including for event-only flows.
Messages arriving during a pause are skipped, including those still in Kafka when resumed.
A platform-published message carries `x-falcone-flow-chain-length`: user publications overwrite
it with `0`; flow-step publications use the originating run's platform-recorded chain length.
Each event-triggered start adds one. Above five, the start is refused and recorded as
`FLOW_CHAIN_LIMIT`, stopping a flow that publishes back to its own topic.

On upgrade from a native installation that did not register platform-event triggers, republish
existing event-triggered flows once, including before starting them manually: older published
versions may use a sequence form that cannot accept event input. Boot does not backfill missing event registrations.
Publication captures current topic offsets, so earlier messages never start runs.

## Running and monitoring

Start a run manually:

```bash
curl -sX POST \
  $API/v1/flows/workspaces/$WS/flows/$FLOW/executions \
  -H "$H" -H 'content-type: application/json' \
  -d '{"version": 3, "input": {"orderId": "o-123", "amount": 4200}}'
# → { "executionId": "...", "status": "Running", "version": 3 }
```

Omit `version` to run the latest published version. Each run is **pinned** to the version it
started on; publishing a newer version never changes an in-flight run.

**Live node status** streams over SSE from
`GET .../executions/{executionId}/events`. The console run view
(`ConsoleFlowRunPage.tsx`, `flowsMonitoringApi.ts`) subscribes and colours each canvas node by
status as the run progresses: `scheduled`, `started`, `retrying`, `completed`, `failed`,
`skipped`, `waiting-approval`. Because a browser `EventSource` cannot send headers, the SSE route
accepts your low-privilege anon key as `?apikey=`.

**Run history** (`ConsoleFlowHistoryPage.tsx`) lists a flow's executions with filters on
**`flowVersion`**, **`status`**, and **`triggerType`** (cron / webhook / platform-event /
manual), paged by continuation token. The filters can only *narrow* — the tenant/workspace
boundary is always injected server-side and cannot be widened.

Mid-run controls: **cancel** (`…/cancellations`), **retry** (`…/retries`), and **send a signal**
(`…/signals/{signalName}`).

## Human approvals

An `approval` node pauses the run until a human approves (or it times out).
`approvers` allows at most 20 `user:<name or id>` or `role:<role>` entries. Only a matching
caller may approve or reject; workspace admins have no override. Omitting it keeps the existing
workspace decision rule. An empty list allows nobody. The run uses its original published list.
Roles are checked with the identity service at decision time, so removing a role also refuses
old tokens (`403 APPROVER_NOT_ALLOWED`). Identity-service errors return
`503 APPROVER_IDENTITY_UNAVAILABLE_RETRY`; a directly named user can still decide.
Service accounts match user entries only; API keys match `user:<key id>` only.
The waiting run shows the allowed entries and decision buttons only to allowed callers.
The decision audit records the matched entry as `matchedApprover`.

For example:

```yaml
- id: approveLarge
  type: approval
  approvers:
    - role:workspace_admin
  timeout: P1D          # optional ISO-8601; on timeout the run continues
  next: notify
```

Approve (or reject) by sending the approval signal to the waiting run:

```bash
curl -sX POST \
  $API/v1/flows/workspaces/$WS/flows/$FLOW/executions/$EXEC/signals/human-approval \
  -H "$H" -H 'content-type: application/json' \
  -d '{"approved": true, "actor": "alice", "nodeId": "approveLarge"}'
```

If a `timeout` is set and elapses first, the run resumes anyway with the timeout recorded in state
(so a later branch can react to it). In the console, a node awaiting approval shows the
`waiting-approval` status.

## Quotas and limits

Flows are metered on **five per-tenant / per-workspace dimensions**
(`packages/provisioning-orchestrator/src/migrations/121-flow-quota-dimensions.sql`):

| Dimension | Scope | Default |
| --- | --- | --- |
| `max_flows` | stored definitions per tenant | 50 |
| `max_flow_versions` | published versions per flow | 20 |
| `max_concurrent_executions` | running executions per workspace | 10 |
| `flow_starts_per_minute` | start rate per workspace | 60 |
| `flow_signal_rate_per_minute` | signal calls per workspace per minute | 120 |

When a dimension is exhausted the API responds **`429`** with
`{ "code": "QUOTA_EXCEEDED", "dimension": "<which>" }` and **no work is done** (the gate runs
before any execution is started). Quota gates are checked *before* the engine is touched, so a
breach never leaves a half-started run.

## A complete example flow

This document validates against the published schema **and** the `FLW-E…` semantic validator with
the real task-type catalog (verified with `flow-definition-validator.mjs`):

```yaml
apiVersion: v1.0
name: order-fulfilment
description: >-
  On a new-order webhook, look up stock, branch on availability, ask a workspace
  admin to approve large orders, then publish a fulfilment event. Re-checked
  hourly by a cron trigger.
inputs:
  orderId:
    type: string
    required: true
  amount:
    type: number
    required: true
triggers:
  - kind: webhook
    path: orders-created
  - kind: cron
    schedule: "0 * * * *"
nodes:
  - id: root
    type: sequence
    steps:
      - checkStock
      - decide
    next: notify
  - id: checkStock
    type: task
    taskType: db.query
    input:
      engine: postgres
      operation: query
      schemaName: shop
      tableName: inventory
    retryPolicy:
      maxAttempts: 5
      backoffCoefficient: 2
      initialInterval: PT1S
      maximumInterval: PT30S
      nonRetryableErrors:
        - SCHEMA_ERROR
      timeouts:
        startToClose: PT1M
  - id: decide
    type: branch
    arms:
      - when: 'checkStock.status == "success" && amount > 1000'
        next: approveLarge
    default: notify
  - id: approveLarge
    type: approval
    approvers:
      - role:workspace_admin
    timeout: P1D
    next: notify
  - id: notify
    type: task
    taskType: events.publish
    input:
      topic: order.fulfilled
      messages:
        - value:
            status: fulfilled
```

Create it, validate it, and publish version 1:

```bash
# 1) create the draft (definition_yaml is the YAML above)
curl -sX POST $API/v1/flows/workspaces/$WS/flows -H "$H" \
  -H 'content-type: application/json' \
  -d "{\"name\":\"order-fulfilment\",\"definition_yaml\": $(jq -Rs . < flow.yaml)}"

# 2) validate (returns FLW-E errors if any)
curl -sX POST $API/v1/flows/workspaces/$WS/flows/$FLOW/validate -H "$H"

# 3) publish — registers the webhook + cron triggers and returns the webhook secret ONCE
curl -sX POST $API/v1/flows/workspaces/$WS/flows/$FLOW/versions -H "$H"
```

## Validation error codes

The validator returns stable codes (`FLW-E001`…`FLW-E009`) — the same set in the editor, on
`validate`, and on `publish`:

| Code | Rule |
| --- | --- |
| `FLW-E001` | Node IDs must be unique |
| `FLW-E002` | The node graph must be acyclic |
| `FLW-E003` | Every referenced node id must exist |
| `FLW-E004` | A sub-flow's `flowId` + `flowVersion` must resolve |
| `FLW-E005` | Expressions must parse (CEL) |
| `FLW-E006` | `taskType` must be in the catalog |
| `FLW-E007` | A cron `schedule` must be a valid POSIX cron (5 fields for native schedules) |
| `FLW-E008` | A wait `duration` must be a valid ISO-8601 duration, or one `${...}` expression on the native engine |
| `FLW-E009` | A branch needs ≥2 arms, or 1 arm + a `default` |

See also: [Flows Architecture](/architecture/flows) · [Flows Runbook](/architecture/flows-runbook).

Native cron schedules accept `options.timezone` (IANA name, default `UTC`) and
`options.catchupWindow` (default `1m`, maximum `1h`). Native overlap supports only
`skip`. A missing civil time runs at the next valid minute; a repeated time runs
once. The timezone option applies to native schedules.

### Native loops, child flows and failure handling

The native engine supports the following combined definition. Publish the child
flow in the same workspace first; publication selects and pins its latest
published version when `flowVersion` is omitted.

```yaml
apiVersion: v1.1
name: Process items
timeout: PT1H
inputs:
  items:
    type: array
    required: true
nodes:
  - id: process
    type: map
    collection: ${input.items}
    maxItems: 200
    maxConcurrency: 10
    failurePolicy:
      mode: continue
    body:
      id: child
      type: sub-flow
      flowId: child-flow-id
      input:
        item: ${item}
        index: ${index}
onFailure:
  id: report
  type: task
  taskType: http.request
  input:
    url: https://example.invalid/failure
    method: POST
    body: ${error}
```

A loop accepts at most 200 items and runs at most 10 concurrently. Choose
`continue` to collect item errors or `fail-fast` to stop on the first failure.
The time limit is an ISO 8601 duration of at most 30 days. The failure step is
one task and receives the original `error` expression context.

The run inspector keeps item results folded, with at most 200 rows. While a
loop runs, it shows observed counts or “Running”; the final output supplies the
total. Child runs have links back to their parent, and the parent step links to
the child. Child runs count toward workspace run quotas. A published version
that uses another flow prevents that flow's deletion and identifies its users.
See the [DSL reference](../architecture/workflow-dsl-reference.md#native-rc-1-flow-controls)
for the publication and compatibility rules.

### RC 1 child history and reference retention

Child runs are reachable through their parent run. Open the parent first to discover
child links, including children waiting for approval; child runs do not appear in
their flow's run history in RC 1.

Deletion checks retain references from every published version, including older
versions after a newer version removes the reference. Published versions cannot be
removed. Publishing A using B, then A without B, then B using A can therefore make
both flows undeletable. Keep this limitation in mind before publishing reciprocal
references; removing a reference in a later version does not release deletion.
