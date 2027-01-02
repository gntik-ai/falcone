# Flow examples

Each marked YAML block is a complete flow. Each marked JSON block is input for
that flow. Follow [Flows](./flows) to sign in, save, validate, publish and run it.
For manual runs, put the input object in the API request's `input` field.
In the console's run dialog, enter the input through the form or the JSON editor.
For schedules use this input when trying the flow manually; the timer supplies no input.
For event starts the JSON shows the envelope supplied by Falcone.

IDs, model names, connection names and addresses below are placeholders. Replace
resource IDs with IDs from your own workspace. No example contains a real secret.

## Relational query

Read the rows of a table.

**Before you start:** A PostgreSQL database `example-db`, schema `public` and table `example_rows` in this workspace. Add one row with a `label` column set to `sample`. The run owner needs read access.

```yaml example=relational-query
apiVersion: v1.0
name: Relational query
nodes:
  - id: readRows
    type: task
    taskType: db.query
    input:
      engine: postgres
      operation: list
      databaseName: example-db
      schemaName: public
      tableName: example_rows
```

**Input to try:**

```json example-input=relational-query
{}
```

**Expected result:** The `readRows` step succeeds. Its `result` contains the sample row.

## Document query

Read the documents of a collection. The installation must have a document database
configured. Otherwise publication returns `NATIVE_MONGO_UNAVAILABLE`.

**Before you start:** A MongoDB database `example-db` and collection `example_docs` in this workspace. Insert one document with `label: sample`. The run owner needs read access.

```yaml example=document-query
apiVersion: v1.0
name: Document query
nodes:
  - id: readDocs
    type: task
    taskType: db.query
    input:
      engine: mongo
      operation: list
      databaseName: example-db
      collectionName: example_docs
```

**Input to try:**

```json example-input=document-query
{}
```

**Expected result:** The `readDocs` step succeeds. Its `result` contains the sample document.

## Store and read a file

Store the UTF-8 text `hello`, then read it back.

**Before you start:** A Storage bucket with ID `00000000-0000-4000-8000-000000000001`. Replace this placeholder with its ID. The run owner needs write and read access.

```yaml example=file
apiVersion: v1.0
name: Store and read a file
nodes:
  - id: files
    type: sequence
    steps:
      - store
      - read
  - id: store
    type: task
    taskType: storage.put
    input:
      bucketId: 00000000-0000-4000-8000-000000000001
      objectKey: flow-example.txt
      body: aGVsbG8=
      contentType: text/plain
  - id: read
    type: task
    taskType: storage.get
    input:
      bucketId: 00000000-0000-4000-8000-000000000001
      objectKey: flow-example.txt
```

**Input to try:**

```json example-input=file
{}
```

**Expected result:** Both steps succeed. The `read` output has body `aGVsbG8=` and content type `text/plain`. This example leaves the file in the bucket.

## Call a Function

Call a published Function with a small object.

**Before you start:** A deployed Function with action ID `00000000-0000-4000-8000-000000000001` that returns its input unchanged. Replace the placeholder with that action ID. The run owner needs invoke access.

```yaml example=function
apiVersion: v1.0
name: Call a Function
nodes:
  - id: call
    type: task
    taskType: functions.invoke
    input:
      actionId: 00000000-0000-4000-8000-000000000001
      params:
        message: hello
```

**Input to try:**

```json example-input=function
{}
```

**Expected result:** The `call` step succeeds. Its `result` contains `message: hello`, with an activation ID.

## Publish an event

Send one JSON message.

**Before you start:** An Events topic named `example-events` in this workspace, with publish access for the run owner.

```yaml example=publish-event
apiVersion: v1.0
name: Publish an event
nodes:
  - id: publish
    type: task
    taskType: events.publish
    input:
      topic: example-events
      messages:
        - key: sample
          value:
            kind: sample
            paid: true
```

**Input to try:**

```json example-input=publish-event
{}
```

**Expected result:** The `publish` output reports `published: 1`. A consumer of the topic receives the message.

## Outside web request

Fetch a public web page.

**Before you start:** Outbound HTTPS access to `example.org`. No workspace resource is needed.

```yaml example=web-request
apiVersion: v1.0
name: Outside web request
nodes:
  - id: fetchPage
    type: task
    taskType: http.request
    input:
      url: https://example.org
      method: GET
```

**Input to try:**

```json example-input=web-request
{}
```

**Expected result:** The `fetchPage` output has `httpStatus: 200` and the page body.

## Email

Send a plain-text message.

**Before you start:** The administrator must configure the platform SMTP server and sender. Replace `recipient@example.org` with a mailbox you control before running; the printed address is only a placeholder.

```yaml example=email
apiVersion: v1.0
name: Email
nodes:
  - id: send
    type: task
    taskType: email.send
    input:
      to:
        - recipient@example.org
      subject: Flow example
      body: hello
```

**Input to try:**

```json example-input=email
{}
```

**Expected result:** The `send` output has `status: success` and a `messageId` after SMTP accepts the message. This does not prove inbox delivery.

## AI answer

Ask for a short answer.

**Before you start:** An enabled AI connection named `example-ai`, accessible to the run owner, with a model that supports text answers. Replace the model placeholder with its model ID.

```yaml example=ai-answer
apiVersion: v1.0
name: AI answer
nodes:
  - id: answer
    type: task
    taskType: llm.complete
    input:
      connectionId: example-ai
      model: example-model
      prompt: Reply with the word hello.
      maxTokens: 20
```

**Input to try:**

```json example-input=ai-answer
{}
```

**Expected result:** The `answer` output contains text in `content` and token counts in `usage`. Wording may vary by model.

## Pause

Wait for one second without holding a worker.

**Before you start:** No extra resource.

```yaml example=pause
apiVersion: v1.0
name: Pause
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

**Input to try:**

```json example-input=pause
{}
```

**Expected result:** The run completes after the one-second timer.

## Branch

Choose a pause based on the input.

**Before you start:** No extra resource.

```yaml example=branch
apiVersion: v1.0
name: Branch
inputs:
  fast:
    type: boolean
    required: true
nodes:
  - id: choose
    type: branch
    arms:
      - when: input.fast == true
        next: short
    default: long
  - id: short
    type: wait
    duration: PT1S
  - id: long
    type: wait
    duration: PT2S
```

**Input to try:**

```json example-input=branch
{
  "fast": true
}
```

**Expected result:** Only `short` runs. With `fast: false`, only `long` runs.

## Steps side by side

Start two independent pauses together.

**Before you start:** No extra resource.

```yaml example=parallel
apiVersion: v1.0
name: Steps side by side
nodes:
  - id: together
    type: parallel
    branches:
      - first
      - second
  - id: first
    type: wait
    duration: PT1S
  - id: second
    type: wait
    duration: PT1S
```

**Input to try:**

```json example-input=parallel
{}
```

**Expected result:** Both pauses complete. They start together rather than waiting for each other.

## Approval with named approvers

Wait for a specific user or role to decide.

**Before you start:** A user whose ID is `00000000-0000-4000-8000-000000000001` or a member of the role `example-reviewers`. Replace these placeholders with an existing user and role.

```yaml example=approval
apiVersion: v1.0
name: Approval with named approvers
nodes:
  - id: review
    type: approval
    approvers:
      - user:00000000-0000-4000-8000-000000000001
      - role:example-reviewers
    timeout: PT10M
    onTimeout: reject
```

**Input to try:**

```json example-input=approval
{}
```

**Expected result:** The run waits at `review`. An allowed caller can approve or reject in the run view. After ten minutes without a decision it records a rejection and continues.

## Loop with a limit of parallel items

Read a public page once per item, with at most two items running together.

**Before you start:** Outbound HTTPS access to `example.org`.

```yaml example=loop
apiVersion: v1.1
name: Loop with a limit of parallel items
inputs:
  items:
    type: array
    required: true
nodes:
  - id: each
    type: map
    collection: ${input.items}
    maxItems: 3
    maxConcurrency: 2
    failurePolicy:
      mode: fail-fast
    body:
      id: fetchItem
      type: task
      taskType: http.request
      input:
        url: https://example.org
        method: GET
```

**Input to try:**

```json example-input=loop
{
  "items": [
    "one",
    "two",
    "three"
  ]
}
```

**Expected result:** The run has three successful item results. A fourth input item is refused by the item limit.

## Flow in a flow

Run a published child and wait for its result.

**Before you start:** Publish the child below first in the same workspace. Replace `00000000-0000-4000-8000-000000000001` in the parent with the returned child flow ID.

Publish this child first as version 1:

```yaml example=child
apiVersion: v1.0
name: Example child
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

Input to try for the child:

```json example-input=child
{}
```

The child pauses for one second, then completes. Parent:

```yaml example=sub-flow
apiVersion: v1.0
name: Flow in a flow
nodes:
  - id: child
    type: sub-flow
    flowId: 00000000-0000-4000-8000-000000000001
    flowVersion: "1"
    input: {}
```

**Input to try:**

```json example-input=sub-flow
{}
```

**Expected result:** The parent completes after the child pauses for one second. Open the parent run to follow the child link.

## Failure step

Run a notification task after a task fails.

**Before you start:** Leave the valid placeholder Function ID `00000000-0000-4000-8000-000000000001` undeployed, so the first task fails. Create the `example-events` topic with publish access.

```yaml example=failure-step
apiVersion: v1.0
name: Failure step
onFailure:
  id: report
  type: task
  taskType: events.publish
  input:
    topic: example-events
    messages:
      - value: ${error}
nodes:
  - id: missing
    type: task
    taskType: functions.invoke
    input:
      actionId: 00000000-0000-4000-8000-000000000001
      params: {}
```

**Input to try:**

```json example-input=failure-step
{}
```

**Expected result:** The run fails at `missing`. The failure task publishes one event with the original error. It does not turn the run into a success.

## Run time limit

Stop a run before a longer pause finishes.

**Before you start:** No extra resource.

```yaml example=run-time-limit
apiVersion: v1.0
name: Run time limit
timeout: PT1S
nodes:
  - id: pause
    type: wait
    duration: PT1M
```

**Input to try:**

```json example-input=run-time-limit
{}
```

**Expected result:** The run times out after about one second, before the pause finishes.

## Schedule with time zone, overlap and catch-up

Start every hour in a named time zone.

**Before you start:** A published flow. No extra workspace resource.

```yaml example=schedule
apiVersion: v1.0
name: Schedule with time zone, overlap and catch-up
triggers:
  - kind: cron
    schedule: 0 * * * *
    options:
      timezone: Europe/Paris
      overlap: skip
      catchupWindow: 5m
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

**Input to try:**

```json example-input=schedule
{}
```

**Expected result:** An hourly tick starts one run. A tick during a running execution is skipped. After downtime, ticks older than five minutes are skipped.

## Web start with a signed request

Accept a signed JSON request from outside Falcone.

**Before you start:** In the console designer, use the flow below, then choose
**Publish**. To set this start without YAML, use **How this flow starts** →
**Add start** → **Over a signed address**, with `example-hook` as the **Address name**.
See [Set the start in the console](./flows#set-the-start-in-the-console).
Copy the address and secret from the window before **Hide secret**. Later,
**Copy address** under **Published starts** copies a full URL; use it as `HOOK_URL`.
If you lose the secret, choose **New secret**, then **Replace secret**. Copy the new
secret before **Hide secret**; the previous secret works for ten more minutes.
Export the secret as `HOOK_SECRET` in your shell; do not put it in a file.

Alternatively, publish through the API described in [Flows](./flows#make-a-flow).
Read `address` and the secret shown once from `triggers.webhooks[]` in the publication
response. With a separate trigger registry, read `triggers.publicWebhooks[]` instead.
To manage an address through the API after publishing in the console, get it with
`GET /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks`, then get a new secret with
`POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/rotate-secret`.
Save the new secret when it is returned.

The API returns the address as a path, `/v1/flow-hooks/{hookId}`. Set `API` to the console/API
hostname from [Flows](./flows#sign-in-and-get-a-token), without a trailing slash.
Export the returned path as `HOOK_ADDRESS`, then build the full URL:

```bash example-signature=url
export HOOK_URL="$API$HOOK_ADDRESS"
```

```yaml example=web-start
apiVersion: v1.0
name: Web start with a signed request
inputs:
  message:
    type: string
    required: true
triggers:
  - kind: webhook
    path: example-hook
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

**Input to try:**

```json example-input=web-start
{
  "message": "hello"
}
```

**Expected result:** A valid request returns HTTP 202 with an execution ID. The run pauses for one second, then completes.

Sign the timestamp, a dot, the delivery ID, another dot and the exact body bytes with HMAC-SHA256. The timestamp
is Unix seconds, within five minutes of the server clock. Keep the delivery ID
when retrying an uncertain response. Set a new ID for a new delivery.

The old `x-falcone-signature` header still accepts `HMAC-SHA256(secret, timestamp + "." + rawBody)` and does not require an id. The same timestamp and body then return the first run under another id or without one; if v2 is present, only v2 is checked and an id is required.

This shell example requires Node and curl. Both programs use the exported values.
The secret stays in memory. Run this block as printed:

```bash example-signature=curl
body='{"message":"hello"}'
timestamp=$(date +%s)
delivery=example-curl-1
export body timestamp delivery
signature=$(node --input-type=module -e 'import { createHmac } from "node:crypto"; process.stdout.write(createHmac("sha256", process.env.HOOK_SECRET).update(process.env.timestamp + "." + process.env.delivery + "." + process.env.body).digest("hex"));')
curl --fail-with-body -sS -X POST "$HOOK_URL" \
  -H 'content-type: application/json' \
  -H "x-falcone-timestamp: $timestamp" \
  -H "x-falcone-signature-v2: $signature" \
  -H "x-falcone-delivery: $delivery" \
  --data-binary "$body"
```

Or save this Node example as `send-hook.mjs` and run `node send-hook.mjs`:

```javascript example-signature=node
import { createHmac } from 'node:crypto';
const body = JSON.stringify({ message: 'hello' });
const timestamp = String(Math.floor(Date.now() / 1000));
const deliveryId = 'example-node-1';
const signature = createHmac('sha256', process.env.HOOK_SECRET)
  .update(timestamp + '.' + deliveryId + '.').update(body).digest('hex');
const response = await fetch(process.env.HOOK_URL, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-falcone-timestamp': timestamp,
    'x-falcone-signature-v2': signature,
    'x-falcone-delivery': deliveryId,
  },
  body,
});
if (!response.ok) throw new Error('Hook refused: ' + response.status);
console.log(await response.json());
```

## Event start with a filter

Start only for messages whose `kind` and `paid` fields match.

**Before you start:** An Events topic named `example-events` in the same workspace, with publish access. Publish the flow before sending the message; older messages do not start it.

```yaml example=event-start
apiVersion: v1.0
name: Event start with a filter
inputs:
  event:
    type: object
triggers:
  - kind: platform-event
    topic: example-events
    filter:
      kind: sample
      paid: true
nodes:
  - id: pause
    type: wait
    duration: PT1S
```

**Input to try:**

```json example-input=event-start
{
  "event": {
    "topic": "evt.example.example-events",
    "key": "sample",
    "headers": {},
    "value": {
      "kind": "sample",
      "paid": true
    },
    "timestamp": "1798588800000"
  }
}
```

**Expected result:** Publishing `{"kind":"sample","paid":true}` starts one run. Changing `paid` to `false` starts none. The run input contains the event envelope shown above; the physical topic and timestamp depend on the installation.

For a payment that fails and a safe notification, see [Step error exits](./step-error-exits).
