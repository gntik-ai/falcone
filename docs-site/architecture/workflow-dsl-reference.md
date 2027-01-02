# Workflow DSL Reference

The complete reference for the **Flow Definition DSL** — the versioned document a tenant authors
(YAML in the console editor, JSON over the API) to define a [Flow](/guide/flows). The contract is
the JSON Schema `packages/internal-contracts/src/flow-definition.json` (`apiVersion: v1.0`), shared
by the console editors and the control-plane validate endpoint. The executor translates supported
constructs into a graph for the native engine and flow worker.
Structural rules are enforced by the schema; semantic rules carry stable `FLW-E…` codes from the
companion validator (`flow-definition-validator.mjs`).

For the narrative guide see [Flows](/guide/flows); for operations see the
[Flows Runbook](/architecture/flows-runbook); for the historical decision record see
[ADR-11](/architecture/adrs).

::: tip Status — Preview
Flows runs on the native engine and is **Preview** under the platform's not-production-ready
posture. It requires the native engine and flow workers to be deployed; unsupported constructs
are rejected at validation or publication. `email.send` needs a configured mail server (see below).
:::

## Document shape

```yaml
apiVersion: v1.0          # required — closed enum, only "v1.0" today
name: order-fulfilment    # required — non-empty
description: Optional human description
inputs:                   # optional — typed parameters (see Inputs)
  orderId: { type: string, required: true }
  amount:  { type: number }
triggers: []              # optional — cron / webhook / platform-event (see Triggers)
nodes:                    # required — ≥1 node; the FIRST node is the entry point
  - id: step-1
    type: task
    taskType: http.request
    input: { url: "https://example.test/ping", method: GET }
canvasMetadata: {}        # optional — editor layout; ignored for execution
```

| Field | Required | Purpose |
| --- | --- | --- |
| `apiVersion` | yes | DSL version — only `v1.0` |
| `name` | yes | Human name (non-empty) |
| `description` | no | Free text |
| `inputs` | no | Typed input parameters (below) |
| `triggers` | no | Cron / webhook / platform-event (below) |
| `nodes` | yes (≥1) | The node graph — **the first node is the entry point** |
| `canvasMetadata` | no | Editor layout; round-trips verbatim, ignored for execution |

Every node has a unique `id` and a `type`. Nodes connect with `next` (and `steps`/`branches`/`arms`
for the composite types). A node `id` referenced in a CEL expression must be **CEL-safe** (no
hyphens), because expressions read a task's output by its node id.

## Minimal flow

The smallest valid document — one task node:

```yaml
apiVersion: v1.0
name: minimal
nodes:
  - id: ping
    type: task
    taskType: http.request
    input:
      url: "https://example.test/health"
      method: GET
```

## Inputs

Typed parameters supplied when a run starts. `type` ∈ `string` · `number` · `boolean` · `object` ·
`array`; each may set `required`, `default`, and `description`.

```yaml
inputs:
  orderId:
    type: string
    required: true
    description: The order to process.
  amount:
    type: number
    default: 0
```

## Node types

Tasks, sub-flows, maps and approvals accept optional `onError: { next: "<step id>" }`.
After retries are exhausted, a caught failure continues at that step. See
[Step error exits](/guide/step-error-exits) for restrictions and safe error-code branching.

Seven node types. Each example below is independently valid.

### `task`

Runs a catalog activity, stores its output under the node `id`, then goes to `next`.

```yaml
- id: charge
  type: task
  taskType: http.request
  input: { url: "https://payments.test/charge", method: POST, body: '{"orderId":"o-1"}' }
  retryPolicy: { maxAttempts: 3, initialInterval: PT1S }
  next: notify
```

### `sequence`

Runs the listed node ids in order, then goes to `next`.

```yaml
- id: prepare
  type: sequence
  steps: [validate, reserve-stock, charge]
  next: ship
```

### `parallel`

Runs **two or more** node ids concurrently, joins, then goes to `next`.

```yaml
- id: fan-out
  type: parallel
  branches: [email-customer, update-crm]   # ≥2 required
  next: done
```

### `branch`

Evaluates each arm's `when` (CEL boolean) in order; routes to the first truthy arm's `next`,
otherwise to `default`. A branch needs **≥2 arms, or one arm plus a `default`** (`FLW-E009`).

```yaml
- id: decide
  type: branch
  arms:
    - when: 'checkStock.status == "success" && amount > 1000'
      next: approveLarge
  default: notify
```

`checkStock` is an upstream task's id; `amount` is a declared input. CEL rules (`FLW-E005`):
identifiers cannot contain hyphens; use function-call form (`size(x) > 0`, not `x.size()`).

#### Step names that expressions cannot use

Names such as `ask`, `format`, `index`, `trueValue` and `nullValue` work in
expressions, including `nodes.ask.output.text`. Only exact keywords are refused
as identifiers: `as`, `break`, `const`, `continue`, `else`, `false`, `for`,
`function`, `if`, `import`, `in`, `let`, `loop`, `namespace`, `null`, `package`,
`return`, `true`, `var`, `void` and `while`.

The match is case-sensitive. Rename a step or input named exactly like a keyword;
for output fields use bracket access such as `nodes.summary.output["as"]`.
The same rules apply to the designer, draft validation, native task inputs
and wait durations. Strings and comments are preserved, and escaped `$${` and
`\${` remain literal text.

### `wait`

Durable timer for an ISO-8601 duration, then `next`. On the native engine,
`duration` may instead be one `${...}` expression spanning the whole value,
for example `duration: '${input.delay}'`.

```yaml
- id: cool-off
  type: wait
  duration: PT15M       # ISO-8601 (FLW-E008)
  next: retry-charge
```

### `approval`

Blocks until a human approval signal (optionally with a `timeout`), then `next`.

```yaml
- id: gate
  type: approval
  approvers: [role:workspace_admin, user:release-reviewer]
  timeout: PT24H        # ISO-8601; optional
  onTimeout: reject     # fail (default) or reject; native engine only
  next: release
```

`onTimeout` says what happens when `timeout` passes without a decision:

- `fail` (the default): the run **fails** with `APPROVAL_TIMEOUT`.
- `reject`: the step is rejected (no decider) and the run goes on to `next`.

Only the native engine has this rule. A run that would use the previous engine is
refused when the definition sets `onTimeout`, with either value
(`422 APPROVAL_ON_TIMEOUT_UNSUPPORTED`; scheduled and sub-flow runs fail with the same code).

Approve/reject by sending the signal to the waiting run:
`POST .../executions/{executionId}/signals/{signalName}`.

On the native engine (beta, non-production) the signal is a decision:

- The body is `{ "approved": true | false, "comment": "..." }`. `comment` is optional, at most
  1,000 characters. The decider is the verified caller.
- Sending the same decision again answers the same. A different one gets `409 ALREADY_DECIDED`
  with `decidedBy` and `decidedAt`; a step that does not wait gets `409 NOT_WAITING`.
- When `timeout` passes without a decision, `onTimeout` applies (see above). On the previous
  engine a definition without `onTimeout` goes on to `next` instead.
- `approvers`, when present, allows only a matching `user:<name or id>` or `role:<role>` entry
  (at most 20). Without it, the existing workspace decision rule applies. An empty list allows
  nobody. The run's published version determines the list, even if a newer version is published.
- Roles are read from the identity service at decision time, never from token roles. A removed
  role stops allowing decisions immediately, including with an older token. Workspace admins
  have no override. A refusal returns `403 APPROVER_NOT_ALLOWED` and records nothing in the run.
- If the identity service fails, role decisions return `503 APPROVER_IDENTITY_UNAVAILABLE_RETRY`;
  retry later. A direct user match still works without the service. Service accounts match only
  user entries. API keys match `user:<key id>` only, never a shared key type or role.
- Waiting run nodes expose `approvalPolicy: { approvers, canDecide }` for the current caller.
  The console shows the list and hides decision buttons for other callers. The decision audit
  includes `matchedApprover`, the entry that authorized the caller.
- A rejection goes on to `next`; branch on `nodes.<id>.output.approved` to stop or divert the run.

Current approval roles are read by the authenticated control plane using its existing
Keycloak admin configuration (`KEYCLOAK_BASE_URL`, `KEYCLOAK_ADMIN_USERNAME`,
`KEYCLOAK_ADMIN_PASSWORD`). The executor forwards the caller authorization through
`CONTROL_PLANE_UPSTREAM` to `/internal/approval-roles`; it needs no admin credentials.
The internal endpoint returns only the verified tenant subject's effective roles.
Platform callers cannot match tenant usernames or tenant roles. A deleted tenant user
has no current roles. Identity outages return `503 APPROVER_IDENTITY_UNAVAILABLE_RETRY`
with a retry message. Legacy approver entries remain visible on pinned runs but unknown
forms match nobody; strict validation applies when definitions are admitted or written.

### `sub-flow`

Runs another **published** flow as a child, then `next`.

```yaml
- id: run-child
  type: sub-flow
  flowId: notify-customer
  flowVersion: "3"
  input: { orderId: "o-1" }
  next: done
```

## Task-type catalog

`taskType` must be one of the first-party catalog
(`apps/workflow-worker/src/activities/catalog-names.mjs`; membership enforced by `FLW-E006`).
Each activity's serialized input **and** output are capped at **2 MiB** (`PAYLOAD_TOO_LARGE`,
non-retryable).

| `taskType` | Required input | Notes / output |
| --- | --- | --- |
| `db.query` | `engine` (`postgres`\|`mongo`), `operation` | + `databaseName`, `schemaName`, `tableName`/`collectionName`, `rowId`/`documentId`, `filter`, `values`/`payload`, `page`. Runs **as your tenant** under RLS/workspace scoping. → `{ status, result }` |
| `storage.put` | `bucketId`, `objectKey`, `body` (base64) | + `contentType?`. → `{ status, objectKey, etag }` |
| `storage.get` | `bucketId`, `objectKey` | → `{ status, objectKey, body (base64), contentType }` |
| `functions.invoke` | `actionId` | + `params?`. → `{ status, activationId, result }` |
| `events.publish` | `topic`, `messages[]` (`{ key?, value }`) | Topic is workspace-scoped; empty `messages` fails. → `{ status, topic, published }` |
| `http.request` | `url` | + `method?`, `headers?`, `body?`, `timeoutMs?` (≤30000), `maxResponseBytes?` (≤10 MiB). SSRF-guarded; strips `authorization`/`cookie`/`x-api-key`. → `{ status, httpStatus, body, headers }` |
| `email.send` | `to[]`, `subject` | + `body?` (plain text). Needs a mail server configured on the native workflow worker, otherwise it is not available. `from` is refused. → `{ status, messageId }` |

Published YAML task examples are checked by `pnpm test:contracts` against the worker activity
input schemas. Failures identify the source file, task, and input field. Task arguments belong
under `input`; `params` and `parameters` are not task node fields.

Example `db.query` and `events.publish` tasks:

```yaml
- id: checkStock
  type: task
  taskType: db.query
  input:
    engine: postgres
    operation: list
    databaseName: app
    schemaName: public
    tableName: inventory
    filter: { sku: "SKU-1" }
  next: decide

- id: notify
  type: task
  taskType: events.publish
  input:
    topic: orders
    messages:
      - { key: "o-1", value: { event: "order.processed" } }
```

## Retry policies

Any `task` node may set `retryPolicy`; the fields map onto the engine's activity retry/timeout
options.

```yaml
retryPolicy:
  maxAttempts: 5
  backoffCoefficient: 2
  initialInterval: PT1S
  maximumInterval: PT30S
  nonRetryableErrors: [VALIDATION_FAILED]
  timeouts:
    startToClose: PT30S
    scheduleToClose: PT5M
    heartbeat: PT10S
```

Activities classify their own failures: deterministic problems (auth, schema, validation, SSRF
block, payload too large) are **non-retryable**; transient ones (network, timeout, HTTP
429/502/503/504) are **retryable** and honour your backoff.

## Triggers

Declare triggers in `triggers[]`; they become live when you **publish** a version. `kind` ∈
`cron` · `webhook` · `platform-event`.

```yaml
triggers:
  - kind: cron
    schedule: "0 * * * *"       # POSIX cron, 5 or 6 fields (FLW-E007)
  - kind: webhook
    path: orders-created        # POST .../triggers/webhooks/{triggerId}, HMAC-signed
  - kind: platform-event
    topic: orders              # existing topic in this workspace
    filter: { kind: created }  # optional exact match on up to five top-level JSON fields
```

- **Webhook**: publishing returns a per-trigger signing secret **once**; deliveries must carry
  `X-Platform-Webhook-Signature: sha256=<hex>` and `X-Platform-Webhook-Id: <delivery-id>` (an
  idempotency key). A missing/invalid signature is `401` with no run started.
- **Cron**: a durable workspace-scoped schedule; default overlap policy is **skip**.
- **Platform event**: `topic` must name an existing topic in the same workspace; publication
  refuses missing, foreign and internal topics. `eventType` is a legacy alias for `topic`.
  `filter` optionally matches up to five top-level JSON fields exactly. The former
  `pg-changes` and `mongo-changes` event types are refused at publication.

## Publish and run

The DSL document rides the Flows API
(`/v1/flows/workspaces/{workspaceId}/flows/…`):

```bash
# 1. create a flow (draft)
curl -sX POST $API/v1/flows/workspaces/$WS/flows -H "$H" \
  -d '{ "name": "order-fulfilment", "definition": { ... } }'      # → { flowId }

# 2. validate the draft (semantic FLW-E checks)
curl -sX POST $API/v1/flows/workspaces/$WS/flows/$FLOW/validate -H "$H"

# 3. publish an immutable version (triggers go live here)
curl -sX POST $API/v1/flows/workspaces/$WS/flows/$FLOW/versions -H "$H"  # → { version }

# 4. start a run
curl -sX POST $API/v1/flows/workspaces/$WS/flows/$FLOW/executions -H "$H" \
  -d '{ "version": 1, "input": { "orderId": "o-1", "amount": 4200 } }'   # → { executionId, status }
```

Authoring/version management is `structural_admin`; running/observing executions is `data_access`.
Live execution status streams over SSE at `…/executions/{executionId}/events`.

## Native RC 1 flow controls

On the native engine, `apiVersion: v1.1` supports a `map` step with a task or
`sub-flow` as its `body`. Set `collection` to an expression, `maxItems` between
1 and 200, `maxConcurrency` between 1 and 10, and `failurePolicy.mode` to
`fail-fast` or `continue`. Other failure policies are refused with the step name.
The body can use `${item}` and `${index}`. Results preserve collection order.

A native `sub-flow` references a flow in the same workspace. Omit `flowVersion`
to select its latest published version, or supply a positive version string.
Publication pins that version and its engine plan hash. Unpublished, foreign,
and self-containing references are refused with the step name. Deleting a flow
used by a published version returns `409 FLOW_IN_USE` and identifies its users.
Publication resolves each distinct child version once, with at most 32 nested
references and 100 distinct child versions; refusals identify the step.
Previously published definitions are never rewritten. An existing reference from
a flow to its own older version does not prevent deletion of that flow.

The optional root `timeout` is a fixed ISO 8601 duration of at most 30 days.
The optional root `onFailure` is one task without `next`, using `${error}` to
inspect the original failure. The original error remains visible beside the
failure task's result. Nested tasks use the normal task credentials and checks;
engine-created child runs contribute to run quota usage.

While a loop runs, the run inspector shows observed counts, such as
“7 done, 1 failed so far”, or just “Running” when item counts are unavailable.
It never treats `maxItems` as a total. Once finished, it reads `{items: [...]}`
to show “11 of 12 done, 1 failed”, with at most 200 items in a folded list.
An item containing a non-null `error` is failed unless its observed task or
child status says otherwise. Fail-fast errors retain the failing index.
When a loop ends without an item output, the inspector shows finished counts,
such as “3 done, 1 failed”, using observed events and child nodes. The folded list
includes their item statuses, results and errors, capped at 200 items. These
counts do not imply a total for items the engine never started. Indexed item
events emit `node-progress` SSE frames (id and nodeId) to refresh counts without
changing the loop status, attempts, output or error.
