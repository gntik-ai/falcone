# Flows

## What a flow is

A flow runs backend steps as one durable job. It can query data, call a Function,
publish an event, or wait for approval. Falcone's native engine saves its state,
so a worker restart does not lose the run. Publish a draft to make an immutable
version. Each run keeps the version it started with.

Flows are Preview and follow the platform's [non-production posture](/).
See [Flow examples](./flow-examples) for a short flow for every step and start.
The [DSL reference](/architecture/workflow-dsl-reference) describes the full format.
The native engine and flow workers must be deployed. Unsupported DSL constructs
are rejected at validation or publication.

## Sign in and get a token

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

## Make a flow

In the console, open **Flows** in your workspace and create a flow. Open its
designer. Use **YAML** to paste a complete flow from [Flow examples](./flow-examples),
choose **Save draft**, then **Publish**. Use **Execution history** to find runs.

A first flow needs no extra resources. It pauses for one second, then completes:

```yaml example=guide-pause
apiVersion: v1.0
name: First flow
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

Input to try:

```json example-input=guide-pause
{}
```

For the API, save an example as `flow.yaml`. Create, validate and publish it:

```bash
curl -sS -X POST "$API/v1/flows/workspaces/$WS/flows" -H "$H" \
  -H 'content-type: application/json' \
  --data "$(jq -Rs '{name: "Example", definition_yaml: .}' < flow.yaml)"
# Set FLOW to the flowId returned above.
curl -sS -X POST "$API/v1/flows/workspaces/$WS/flows/$FLOW/validate" -H "$H"
curl -sS -X POST "$API/v1/flows/workspaces/$WS/flows/$FLOW/versions" -H "$H"
```

### Where flows live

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

### Designing on the canvas

The console flow **designer** (`apps/web-console-next/src/pages/consoleFlowDesigner.tsx`,
`consoleFlowDesigner/`) is a node graph. Drag node types from the **palette** (populated from the
`GET .../task-types` catalog), connect them, and fill each node's property panel. The designer
distinguishes the node types — `sequence`, `parallel`, `task`, `branch`, `wait`,
`approval`, `map`, `sub-flow` — and renders task inputs from the catalog schema, so a `db.query` task
shows the engine/operation/table fields and an `http.request` task shows the URL/method fields.

The canvas position/layout of each node is stored under a free-form `canvasMetadata` block in the
definition. It **round-trips verbatim and is ignored for execution** — moving a node never changes
behaviour (`flow-definition.json` `canvasMetadata`).

### YAML editing with schema autocomplete

A flow is, at heart, a YAML document. The console's **YAML editor**
(`consoleFlowDesigner/FlowYamlEditor.tsx`, Monaco + `monaco-yaml`) gives you schema-driven
autocomplete and on-the-fly validation: every keystroke runs the same `FLW-E…` semantic rules
the server enforces, anchoring each diagnostic to the offending line. **Publish** is disabled
while validation errors remain. **Save draft** is disabled only while saving or publishing.

> [!NOTE]
> **Comment policy.** While you edit YAML directly, your comments stay in the editor buffer for
> that session. But the canvas works from the *structured* definition: the moment a flow
> round-trips **YAML → canvas → YAML** (e.g. you switch to the designer and back), comments are
> **discarded** and keys are re-emitted in a canonical, deterministic order with `canvasMetadata`
> always last (`apps/web-console-next/src/pages/consoleFlowDesigner/yaml-serialiser.ts`). Keep anything you must
> preserve inside fields (`description`, node `name`), not in `#` comments.

## Steps

### The flow document

A flow document has a fixed shape (schema: `packages/internal-contracts/src/flow-definition.json`,
`apiVersion: v1.0` or `v1.1`):

| Field | Required | Purpose |
| --- | --- | --- |
| `apiVersion` | yes | DSL version — `v1.0` or `v1.1`; `map` needs `v1.1` |
| `name` | yes | Human name |
| `description` | no | Free text |
| `inputs` | no | Typed input parameters: `{ <name>: { type, required?, default?, description? } }` (`type` ∈ `string`/`number`/`boolean`/`object`/`array`) |
| `triggers` | no | Cron / webhook / platform-event declarations (below) |
| `nodes` | yes (≥1) | The node graph — the **first node is the entry point** |
| `timeout` | no | Run time limit, such as `PT1H` |
| `onFailure` | no | One task to run after failure; it can read `${error}` |
| `canvasMetadata` | no | Editor layout; ignored for execution |

Tasks, sub-flows, maps and approvals accept optional `onError: { next: "<step id>" }`.
After retries are exhausted, a caught failure continues at that step. See
[Step error exits](/guide/step-error-exits) for restrictions and safe error-code branching.

### Step types

| `type` | Required fields | Behaviour |
| --- | --- | --- |
| `sequence` | `steps[]` | Run each listed node id in order, then go to `next` |
| `parallel` | `branches[]` (≥2) | Run all branch node ids concurrently, then go to `next` |
| `task` | `taskType` | Run a catalog activity (below); store its output; go to `next` |
| `branch` | `arms[]` | Evaluate each arm's `when` (CEL) in order; route to the first truthy arm's `next`, else `default` |
| `wait` | `duration` | Durable timer for an ISO-8601 duration, then `next` |
| `approval` | — | Block until a human approval signal (optionally `timeout`), then `next` |
| `map` | `collection`, `maxItems`, `maxConcurrency`, `failurePolicy`, `body` | Run a task or child flow for each item; use `v1.1` |
| `sub-flow` | `flowId` | Run another published flow as a child, then `next`; publication pins the latest version if `flowVersion` is omitted |

Every node has a unique `id` (your stable handle — it is also how the node shows up in
monitoring). A `branch` needs **at least two arms, or one arm plus a `default`**.

### Task types

Task nodes invoke first-party **activities**. The catalog is fixed
(`apps/workflow-worker/src/activities/`); each task's input/output schema below is the
authoritative contract the palette and validator use.

#### `db.query` — relational / document query

Runs a PostgreSQL or MongoDB data operation **as your tenant**, under the same RLS / workspace
scoping as the data API.

- **Input:** `engine` (`postgres`|`mongo`, required), `operation` (required), plus
  `databaseName`, `schemaName`, `tableName` / `collectionName`, `rowId` / `documentId`, `filter`,
  `values` / `payload`, `page`.
- Use `operation: list` to read rows or documents. `query` is not a data API operation.
- **Output:** `{ status: "success", result }`.

MongoDB queries support literal operations `list`, `get`, `insert`, `update`,
`replace` and `delete`, with document API fields and answers. Filters and documents
can contain expressions; the verified run fixes the tenant and workspace. Inserts
without `_id` get a stable id per run, step and loop item. Reads, replacements,
deletions and `$set`/`$unset` updates can retry; upserts need a fixed `documentId`.
Other updates fail with `MONGO_OUTCOME_UNKNOWN` after an uncertain outcome.
These steps require a configured document database.

#### `storage.put` — upload an object

- **Input:** `bucketId`, `objectKey`, `body` (base64), `contentType?` (all but `contentType` required).
- **Output:** `{ status: "success", objectKey, etag }`.

#### `storage.get` — download an object

- **Input:** `bucketId`, `objectKey` (required).
- **Output:** `{ status: "success", objectKey, body (base64), contentType }`.

#### `functions.invoke` — call a serverless function

- **Input:** `actionId` (required), `params?`.
- **Output:** `{ status: "success", activationId, result }`.

#### `events.publish` — publish to the event bus

- **Input:** `topic`, `messages[]` (`{ key?, value }`) (required). The topic is scoped to your
  workspace; an empty `messages` array fails immediately.
- **Output:** `{ status: "success", topic, published }`.

#### `http.request` — outbound HTTP/HTTPS

Calls a caller-supplied URL with an **SSRF guard** (it resolves and pins the target IP and blocks
internal addresses, so a flow cannot be used to reach cluster-internal services). It never
forwards your platform credentials and strips `authorization`/`cookie`/`x-api-key` headers.

- **Input:** `url` (required), `method?`, `headers?`, `body?`, `timeoutMs?` (default 10000; maximum 30000),
  `maxResponseBytes?` (≤10 MiB). The task output must still fit within 1 MiB,
  including the response body and headers. A larger `maxResponseBytes` cannot bypass
  this output limit.
- **Output:** `{ status: "success", httpStatus, body, headers }`.

#### `email.send` — send email

Sends one plain-text message through the mail server configured for the installation
(Beta, non-production; native workflow worker only). Where no mail server is configured the step
is not available, and it never silently succeeds.

- **Input:** `to` (required, 1–20 addresses), `subject` (required, ≤300 characters, no line
  breaks), `body?` (plain text, ≤256 KiB). `from` is refused: the sender is set by the platform.
- **Output:** `{ status: "success", messageId }`.

When it is unclear whether the server accepted a message, the step fails without
a retry. Starting a new run can send another message.

> [!IMPORTANT]
> **Payload limits.** Each task's evaluated input, including `functions.invoke`,
> is capped at **1 MiB** (`INVALID_EXPRESSION`,
> engine `packages/engine/src/graph/task.ts`). The engine checks this before
> calling the worker. A literal input above 1 MiB is refused at publication.
> Serialized task output is capped at **1 MiB** (`OUTPUT_TOO_LARGE`,
> `apps/workflow-worker/src/native-worker-runtime.mjs`). These failures are
> non-retryable. Keep task inputs and outputs small — pass identifiers, not large blobs.

#### `llm.complete` — get an AI answer

Use `model`, `connectionId`, and either `prompt` or `messages`. Create an AI
connection first. The result includes `content`, `usage`, `model` and `finishReason`.

#### AI model prices and spending

Administrators can set prices per million input and output tokens on the console’s
AI provider page. Empty cache prices use the input price. An own price overrides
Falcone’s price; removing it uses Falcone’s price again, if one is available.
The API does not expose a catalog price beneath an override; resetting warns that
the model may have no price. Batch prices stay unchanged. A new price applies from now on; earlier calls keep
their recorded cost. Without a price, AI steps stop while a limit is set.

The currency is fixed permanently by the first price list, limit, or priced call
using Falcone’s USD list. Falcone’s prices apply only in their currency. Choose
one of the last six UTC months for costs and tokens by model; the table and total
use the same summary. The table also reads the monthly ledger to flag models where some calls had no price.
If call details cannot be read, a notice explains that costs exclude unpriced calls.
The ledger route `GET /v1/workspaces/{workspaceId}/llm-usage/ledger` shows each call,
with `costMicros: null` where there was no price.

Saving checks the latest list and preserves entries outside the edited models.
The API has no conditional update, so a save between the final read and write can
still be overwritten. The console reads again after saving to detect a newer list.

### Loops, child flows and failure steps

A `map` needs `v1.1`. Set a collection, item limit and parallel item limit.
Its body is one task or child flow. `failurePolicy.mode: continue` collects item
errors; `fail-fast` stops on the first failure. The run inspector folds item results
into at most 200 rows. During execution it shows observed counts or “Running”.
The final output supplies the total.

Publish a child in the same workspace before its parent. A child counts toward
workspace run quotas. Open its parent run to find the child, including a child
waiting for approval. RC 1 does not list children in their own flow's run history.
The parent and child views link to each other.

A published version that uses another flow prevents that flow from being deleted.
The refusal names the flows that use it (`409 FLOW_IN_USE`).
Every published version retains its child references, even after a newer version
removes them. Published versions cannot be removed. Reciprocal references across
versions can therefore make both flows undeletable.

`onFailure` is one task. It receives `${error}` from the failed run. `timeout`
sets the run time limit. See the [examples](./flow-examples) for both.

### CEL expressions

`branch` arm conditions (`when`) are **CEL** (Common Expression Language) boolean expressions,
evaluated against the run's accumulated state. Read a task's output with
`nodes.<id>.output.<field>` and a declared input with `input.<name>`.
For example, use `nodes.checkStock.output.status == "success" && input.amount > 1000`.
Task templates use `${input.amount}`; loop bodies can read `${item}` and `${index}`.
A whole template preserves the value's type.

This flow reads a public page, then branches on that task's status and the input.
It needs outbound HTTPS access to `example.org`.

```yaml example=guide-output-branch
apiVersion: v1.0
name: Branch on task output
inputs:
  amount:
    type: number
    required: true
nodes:
  - id: checkStock
    type: task
    taskType: http.request
    input:
      url: https://example.org
      method: GET
    next: choose
  - id: choose
    type: branch
    arms:
      - when: nodes.checkStock.output.status == "success" && input.amount > 1000
        next: large
    default: small
  - id: large
    type: wait
    duration: PT2S
  - id: small
    type: wait
    duration: PT1S
```

Input to try:

```json example-input=guide-output-branch
{"amount": 4200}
```

Expected result: After the request succeeds, only `large` runs. With `amount: 100`,
only `small` runs. A failed request fails the run before the branch.

> [!WARNING]
> CEL has two rules that trip people up, both enforced by the validator (`FLW-E005`):
> - **Identifiers cannot contain hyphens.** A node referenced in an expression must have a
>   CEL-safe id (`checkStock`, not `check-stock`), because the expression reads its output by id.
> - **Use function-call form, not method form** — `size(x) > 0`, **not** `x.size() > 0`.
>
> Useful built-ins: `has(x.field)`, `size(list)`, comparison/logical operators (`==`, `!=`,
> `>`, `&&`, `||`), `x != null`.

### Retry policies

Any `task` node may carry a `retryPolicy`. The fields map directly onto the engine's activity
retry/timeout options:

| DSL field | Meaning |
| --- | --- |
| `maxAttempts` | Maximum attempts (1–20) |
| `backoffCoefficient` | Exponential backoff multiplier (≥1) |
| `initialInterval` | ISO-8601 duration for the first retry wait (e.g. `PT1S`) |
| `maximumInterval` | ISO-8601 cap on the retry wait (e.g. `PT30S`) |
| `nonRetryableErrors[]` | Error codes that must **not** be retried |
| `timeouts.startToClose` / `scheduleToClose` / `heartbeat` | Per-attempt timeouts |

Activities classify their own failures: deterministic problems (auth, schema, validation, SSRF
block, payload too large) are **non-retryable** and stop immediately; transient ones (network,
timeout, HTTP 429/502/503/504, broker unavailable) are **retryable** and honour your backoff.
Listing a code in `nonRetryableErrors` forces it to stop even if it would otherwise retry.

## Starts

Start manually from the console or API. Set other starts in the console, or write
YAML under `triggers[]`. See [complete examples](./flow-examples).

### Set the start in the console

In the designer, open **How this flow starts** and choose **Add start**:

- **On a schedule**: choose a preset from **Schedule choices**, or choose
  **Free cron text** and enter a **Cron expression**. Set **Time zone**, then choose
  **Preview planned times** to read the **Next five planned times**.
- **Over a signed address**: enter an **Address name**. The address exists after
  publishing.
- **On an event of this workspace**: choose a **Workspace topic**. Use
  **Add field match** to add up to five matches, entering a **Field** and a
  **Match value (JSON)** for each. Text needs JSON quotes, for example `"paid"`.

Starts use the published version. Choose **Publish** after every change to apply it.
After publishing, a window shows each new signed address and its secret once.
Copy both before choosing **Hide secret**. Later, **Copy address** under
**Published starts** copies the full URL, including the console's origin.
If you lose the secret, choose **New secret**, then **Replace secret**, and copy
its replacement before **Hide secret**. The previous secret works for ten more minutes.

### Published starts

On the flow's page, **Published starts** shows whether each start is **Active** or
**Paused**, and its **Last run** with a link and status when available. Schedules
also show the **Next planned run**; event starts show the topic they wait for.
**Pause** and **Resume** on a schedule or event affect all schedules and events of
this flow together. Each signed address has its own **Pause** and **Resume**.

### Write starts in YAML

As a second way, declare starts under `triggers[]` in YAML and publish the version.
The following sections describe these fields.

### Schedule

Use `kind: cron` and a five-field POSIX `schedule`. Set `options.timezone` to an
IANA zone (default `UTC`). Only `options.overlap: skip` is supported.
`options.catchupWindow` defaults to `1m` and allows at most `1h`. A missed time
outside that window is skipped. A missing civil time runs at the next valid minute;
a repeated time runs once. Schedules are durable and scoped to the workspace.

### Webhook (with HMAC signing)

Declare `kind: webhook` and a `path` in `triggers`.

Publish in the console as described above, or through the API.
The API returns `triggers.webhooks[]` with a random public `address` path and a
per-trigger `secret`, shown once. When a separate trigger registry is configured, public-hook
disclosures are in `triggers.publicWebhooks[]`;
`triggers.webhooks[]` retains the separate legacy route secrets, refreshed on each publication,
for the authenticated `POST /v1/flows/workspaces/{workspaceId}/triggers/webhooks/{triggerId}` route.
That legacy route continues to use `x-platform-webhook-signature: sha256=<hex>`,
with the HMAC computed over the raw body without a timestamp prefix. Save each route's secret securely. The public address and its secret stay the same
across published versions; removing the trigger or flow removes the address.
The address is a relative path, `/v1/flow-hooks/{hookId}`. Build the full URL by
joining `$API` from the sign-in section (without a trailing slash) and the returned address.
To manage an address through the API after publishing in the console, get it with
`GET /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks`, then get a new secret with
`POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/rotate-secret`.
Save that secret when it is returned.

Send `POST /v1/flow-hooks/{hookId}` from outside Falcone without a sign-in. Tenant, workspace,
and flow are resolved from the stored hook; caller-supplied identity headers cannot change them.
Use `Content-Type: application/json` and a JSON object matching the flow's declared `inputs`,
with at most **256 KiB** of raw request bytes. Include these headers:

- `x-falcone-timestamp`: Unix time in seconds, within five minutes of Falcone's clock.
- `x-falcone-signature-v2`: hexadecimal `HMAC-SHA256(secret, timestamp + "." + deliveryId + "." + rawBody)`.
  Sign the exact bytes sent, including whitespace and Unicode encoding.
- `x-falcone-delivery`: required delivery identifier for v2, 1–128 characters. Reusing an identifier
  returns the same run for 30 days on the same address. Different addresses have independent identifiers.

The old `x-falcone-signature` form still accepts `HMAC-SHA256(secret, timestamp + "." + rawBody)` with an optional delivery id (defaulting to `SHA-256(timestamp + "." + rawBody)`). With that form, the same timestamp and body return the first run even under another id or without one; when the v2 header is present, it alone decides authentication and requires an id.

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

Declare `kind: platform-event`. `topic` names an existing Events topic in the same workspace; `eventType` is its legacy alias.
Publication refuses foreign, physical and internal topics. An optional `filter` matches at most
five top-level JSON fields exactly, including their types. Omit it to match every message.
Event starts use one Kafka consumer group per installation
(`FLOW_TRIGGER_CONSUMER_GROUP`, default `flows-trigger-consumer`). Native triggers remain in
Falcone; no trigger is registered in the workflow engine. Registration changes are discovered
every ten seconds without restarting. Keep the group name identical across executor replicas.

Publication records each partition's next offset. Older messages never start the flow, even if
another trigger already consumes that topic. Each matching message starts at most one run per
trigger, using the trigger, topic, partition and offset as its idempotency identity.
The input is an object with `event.topic`, `event.key`, `event.headers`, `event.value` and
`event.timestamp`. For a complete input, see [Event start](./flow-examples#event-start-with-a-filter).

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

## Look at a run

Start a run manually:

```bash
curl -sX POST \
  $API/v1/flows/workspaces/$WS/flows/$FLOW/executions \
  -H "$H" -H 'content-type: application/json' \
  -d '{"version": 1, "input": {}}'
# → { "executionId": "...", "status": "Running", "version": 1 }
```

Omit `version` to run the latest published version. Each run is **pinned** to the version it
started on; publishing a newer version never changes an in-flight run.

**Live node status** streams over SSE from
`GET .../executions/{executionId}/events`. The console run view subscribes and colours each canvas node by
status as the run progresses: `scheduled`, `started`, `retrying`, `completed`, `failed`,
`skipped`, `waiting-approval`. Because a browser `EventSource` cannot send headers, the SSE route
accepts your low-privilege anon key as `?apikey=`.

Open **Execution history** to find a flow's runs. For native flows, use **Trigger**
to filter by what started the run: **Manual**, **Scheduled**, **Webhook**,
**Platform event**, or **Unknown**. Filter by **Version**, **Started after**, and
**Started before**, or choose **Status**: **Running**, **Completed**, **Failed**,
**Canceled**, or **Terminated**. Use **Previous** and **Next** to move between pages.
The API uses `flowVersion` and `StartTime` query terms, `status`, `triggerType`, and
continuation tokens. Filters only narrow the results; the server always enforces
the tenant and workspace boundary.

For a running execution, the API supports cancellation (`…/cancellations`) and
signals (`…/signals/{signalName}`).

## Approvals

An `approval` node pauses the run until a human approves (or it times out).
An approver needs access to the workspace.

`approvers` allows at most 20 `user:<name or id>` or `role:<role>` entries. Only a matching
caller may approve or reject; workspace admins have no override, with the one exception below. Omitting it keeps the existing
workspace decision rule. An empty list allows nobody. The run uses its original published list.
Roles are checked with the identity service at decision time, so removing a role also refuses
old tokens (`403 APPROVER_NOT_ALLOWED`). Identity-service errors return
`503 APPROVER_IDENTITY_UNAVAILABLE_RETRY`; a directly named user can still decide.
Service accounts match user entries only; API keys match `user:<key id>` only.
The waiting run shows the allowed entries and decision buttons only to allowed callers.
The decision audit records the matched entry as `matchedApprover`.

The exception: when **every** entry is a `user:` entry and none of the named users exists any
more, an administrator of the workspace may decide. A `role:` entry, or one named user who still
exists (also a disabled one, a service account or an active API key), keeps the rule above. The
identity service is asked at decision time; without an answer nothing is decided (`503`). The audit
records `matchedApprover: workspace-admin:no-named-user-exists`.

### Forms and email reminders

An approval step can ask for values (`form`) and remind people by email (`reminders`). Both need the
native engine, with approval forms and reminders. This flow asks for an amount and a reason for a
purchase, and sends one reminder after a day:

```yaml
apiVersion: v1.0
name: Purchase
nodes:
  - id: review
    type: approval
    name: Approve the purchase
    approvers: ["role:workspace_admin"]
    timeout: P3D
    form:
      - { name: amount, label: Amount, type: number, required: true }
      - { name: reason, label: Reason, type: text, required: true, maxLength: 500 }
    reminders:
      to: ["purchasing@example.org"]
      subject: A purchase waits for approval
      after: P1D
    next: record
  - id: record
    type: task
    taskType: events.publish
    input:
      topic: purchases
      messages:
        - value:
            approved: ${nodes.review.output.approved}
            values: ${nodes.review.output.values}
```

A `form` has 1 to 20 fields. Each has a `name` (unique in the step), a `label` and a `type`: `text`,
`number`, `boolean`, `date` (`YYYY-MM-DD`) or `choice` (1 to 50 `options`). `required` applies to
approving; rejecting needs no values. `maxLength` applies to text fields.

A later step reads an answer as `nodes.<id>.output.values.<name>`, for example
`nodes.review.output.values.amount > 1000`. Where a step ID or a field name cannot be read that way
(a hyphen, a space, or a word such as `in`), use brackets: `nodes["approval-1"].output.values["in"]`.
A field left empty, and every field after a rejection by the time limit, is not in `values`: reading it
fails the expression.

The values are sent with the decision (`"values": {"amount": 1200.5, "reason": "Laptops"}`, at most
64 KiB, numbers as JSON numbers). Falcone checks who may decide first. A wrong value answers
`422 APPROVAL_VALUES_INVALID` with `field` and `reason`, and the step keeps waiting. While it waits,
only those who may decide get the form in the run view. After the decision, whoever may read the run's
data sees the values. The audit records only that values were given.

`reminders` takes `to` (1 to 10 fixed addresses), `subject` and `text` (fixed texts, no expressions),
`onStart` (`true` sends a mail when the step starts to wait), `after`, `every` and `max` (1 to 10).
`after` and `every` are ISO 8601 durations of at least five minutes; `after` must be shorter than
`timeout`, and `every` needs a `max` of 2 to 10. No reminder is sent after the decision, the time limit
or a cancellation.

Each mail holds the flow name, the step name, the run, the time limit and, from the second mail on,
`Reminder n`. It never holds run data, input or values. It links to the run when the administrator set
`NATIVE_WORKER_CONSOLE_URL` on the flow worker; otherwise it names the run's ID. Receiving a mail gives
no right to decide. The mails need the platform mail server of the [email step](#email-send-send-email);
publication does not check that one is configured, and without it every reminder fails. A failed
reminder shows on the run page and never changes the run.

### Deleting a user

On the Members page a platform administrator, or an administrator of the same organization, can
delete a user (`DELETE /v1/iam/realms/{realmId}/users/{userId}`). Deleting oneself
(`409 USER_DELETE_SELF`) and deleting the last administrator of an organization
(`409 LAST_TENANT_ADMIN`) are refused. Deleting the only administrator of a workspace, or removing
their workspace access, is allowed with a warning that names the workspace. Sessions end at once. An access token already issued keeps working for its lifetime
plus 60 seconds of tolerance (6 minutes with the default 300 second lifetime), and a live
connection that is already open stays open until it closes. Runs, audit entries, files, flows,
Functions, schedules, webhooks, service accounts and API keys stay. A repeated request after a
failure finishes the same deletion, with one audit entry.

Approve (or reject) by sending the approval signal to the waiting run:

```bash
curl -sX POST \
  $API/v1/flows/workspaces/$WS/flows/$FLOW/executions/$EXEC/signals/human-approval \
  -H "$H" -H 'content-type: application/json' \
  -d '{"approved": true, "nodeId": "review"}'
```

Set `onTimeout: reject` to record a rejection and continue, or `onTimeout: fail`
to fail the run. The default is `fail`. A rejection continues the run. To choose
a path after the decision, use a branch with `when: nodes.review.output.approved == true`
for an approval node named `review`, and a default arm for rejection. In the console, a node awaiting approval shows the
`waiting-approval` status.

## Repeat and cancel

In the run view, choose **Run again from the beginning** on any finished run to start a new execution.
Cancel is available for a running execution. The API controls are:

```bash
curl -sS -X POST "$API/v1/flows/workspaces/$WS/flows/$FLOW/executions/$EXEC/retries" -H "$H"
curl -sS -X POST "$API/v1/flows/workspaces/$WS/flows/$FLOW/executions/$EXEC/cancellations" -H "$H"
```

Retry is a new execution; it does not edit the old history. A task's `retryPolicy`
controls retries within a run. Keep side effects safe to repeat.

## Continue a failed run

On a failed run, **Continue from the failed step** keeps completed steps and their
outputs, original times and approval decisions. The confirmation lists the steps
kept and the steps that start again, estimated from the saved run. It also names
existing continuations; you may create another. The engine uses the original
pinned version even if a newer version has been published. The new run is listed
separately as a manual run started by you. Its page links to the source run and
shows which steps the engine actually restarted (`resumedFrom`) and kept
(`reused`). The source run links to its continuations when that information is
available. The same access rules and secret masking apply to kept outputs.

**Run again from the beginning** repeats every step, as before. It can repeat an
email, payment or approval that already completed.

An **unknown outcome** means an action may already have taken effect even though
its result was lost. After a continuation refusal, a second confirmation names
those steps and asks whether to repeat them. Check the external system before
confirming. Only this confirmation sends `repeatUnknown: true`, with a new
idempotency key. Retrying a request whose answer was lost keeps its existing key.

A continuation can be refused if the run is not failed, is a child run, or its
saved state or plan is unavailable. Continue the parent of a child run. An older
engine that does not support continuation returns a clear error; it never falls
back to starting from the beginning. Continuation requires permission to run the
flow. It is currently intended for falcone-staging with the approved engine.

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

| Limit | Value | Source |
| --- | --- | --- |
| Event-start chain | 5 starts | `apps/control-plane-executor/src/runtime/flow-event-delivery.mjs` |
| Event value and full input | 256 KiB each | `apps/control-plane-executor/src/runtime/flow-event-delivery.mjs` |
| Loop | 200 items, 10 at once | `apps/control-plane-executor/src/runtime/native-flow-definition.mjs` |
| Child flow depth | 5 | `falcone-workflow/packages/engine/src/graph/types.ts` (`MAX_SUB_FLOW_DEPTH`) |
| Distinct child references | 100 | `apps/control-plane-executor/src/runtime/native-flow-references.mjs` |
| Run time limit | 30 days | `packages/internal-contracts/src/flow-native-limits.mjs` |
| Wait duration | 30 days | engine `packages/engine/src/graph/duration.ts` |
| Email recipients | 20 | `apps/workflow-worker/src/activities/email-send.mjs` |
| Task input | 1 MiB | engine `packages/engine/src/graph/task.ts` |
| Task output | 1 MiB | `apps/workflow-worker/src/native-worker-runtime.mjs` |

Task timeouts use `retryPolicy.timeouts.startToClose`, `scheduleToClose` and
`heartbeat`. There is no single maximum for every task: a Function request has a
90-second deadline. Requests for MongoDB `db.query`, `storage.put`, `storage.get` and `events.publish`
have a 55-second deadline in `apps/workflow-worker/src/native-worker-runtime.mjs`.
PostgreSQL `db.query` uses `REQUEST_TIMEOUT_MS`, a default of 10 seconds,
in that file. `email.send` has a default timeout of 60 seconds in
`apps/workflow-worker/src/activities/smtp-client.mjs`.
`http.request` defaults to 10 seconds; `timeoutMs` can raise it to 30 seconds
(`apps/workflow-worker/src/activities/http-request.mjs`). `llm.complete` has no fixed request
deadline there; it follows the task lease and cancellation. A shorter configured
task timeout can stop a request sooner. The workspace concurrency default of 10 and the
other quota defaults above come from
`packages/provisioning-orchestrator/src/migrations/121-flow-quota-dimensions.sql`;
an installation or plan can change them.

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
| `FLW-E007` | A cron `schedule` must be a valid POSIX cron (5 fields) |
| `FLW-E008` | A wait `duration` must be a valid ISO-8601 duration, or one `${...}` expression on the native engine |
| `FLW-E009` | A branch needs ≥2 arms, or 1 arm + a `default` |

Runtime errors include `QUOTA_EXCEEDED` (429), `FLOW_CHAIN_LIMIT`,
`EVENT_TOO_LARGE`, `INVALID_EXPRESSION` (evaluated task input above 1 MiB),
`OUTPUT_TOO_LARGE` (task output above 1 MiB), and `CAPABILITY_UNAVAILABLE`.
`APPROVER_NOT_ALLOWED` (403) refuses an approval; retry
`APPROVER_IDENTITY_UNAVAILABLE_RETRY` (503) when identity lookup recovers.
Public hooks use 401 for unknown, paused, expired or incorrectly signed requests,
400 for invalid input, and 429 with `Retry-After` for admission limits.

See [Flows Architecture](/architecture/flows) and [Flows Runbook](/architecture/flows-runbook).
