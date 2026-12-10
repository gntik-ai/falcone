# ctr-telemetry-context

Version: v1

## Propagation

An honour boundary continues its permitted Falcone parent trace. A restart
boundary creates a new root and records the specified link without adopting
the linked span as its parent.

| Boundary | Mode | Link | Permitted parents | Link target | Rationale |
| --- | --- | --- | --- | --- | --- |
| gateway | restart | link | none | external W3C context | Caller context is untrusted. A new root prevents callers from joining or forging Falcone traces. Link valid caller context when permitted to preserve correlation. |
| admission | honour | none | gateway | none | The Falcone gateway span belongs to the same request and trust domain. Continuing it keeps the HTTP path in one trace. |
| event dispatch | restart | link | none | producer span in the verified envelope | Each delivery or retry is a separate unit of work. The verified envelope supplies the producer span, including for direct S3 producers. |
| dispatch | honour | none | admission, event dispatch, workflow worker | none | Each Falcone-created parent is already in the trace and continuing it keeps its path in one trace. |
| worker | honour | none | dispatch | none | The authenticated dispatch request supplies the parent context. Guests cannot supply it. |
| host call | honour | none | worker | none | The host creates the span under the worker span and guests cannot set its context. |
| workflow worker | honour | none | gateway, host call | none | Falcone-set Temporal headers carry the parent and keep the Temporal path in one trace. A start outside the gateway or host-call path (schedule, timer, operator action) begins a new trace root with no parent and no link. Its admission record supplies the scope. |

## Paths

| Trigger | Path |
| --- | --- |
| HTTP | gateway > admission > dispatch > worker > host call |
| Temporal | workflow worker > dispatch > worker > host call |
| Event | event dispatch > dispatch > worker > host call |

## Log fields

Populate these fields from verified identity or verified invocation context.
Payload fields and guest-supplied values are forbidden sources.

| Field | Source |
| --- | --- |
| tenant_id | verified identity |
| workspace_id | verified identity |
| function | verified invocation context |
| revision | verified invocation context |
| activation_id | verified invocation context |
| invocation_key | verified invocation context |
| attempt_id | verified invocation context |
| workflow_id | verified invocation context |
| run_id | verified invocation context |
| activity_id | verified invocation context |
| trace_id | verified invocation context |
| span_id | verified invocation context |

## Redaction

Deny list: tokens, Authorization, cookies, execution credentials, build credentials, secret values, bodies.

Apply the deny list and the per-boundary allow-list on intake write and
re-apply both on retrieval read. The deny list takes precedence. Keep only the
listed trusted context fields when available at that boundary. Trace propagation
headers and envelope contexts follow the propagation table.

| Boundary | Allowed keys |
| --- | --- |
| gateway | tenant_id, workspace_id, trace_id, span_id |
| admission | tenant_id, workspace_id, function, revision, activation_id, invocation_key, trace_id, span_id |
| event dispatch | tenant_id, workspace_id, function, revision, activation_id, invocation_key, trace_id, span_id |
| dispatch | tenant_id, workspace_id, function, revision, activation_id, invocation_key, attempt_id, workflow_id, run_id, activity_id, trace_id, span_id |
| worker | tenant_id, workspace_id, function, revision, activation_id, invocation_key, attempt_id, workflow_id, run_id, activity_id, trace_id, span_id |
| host call | tenant_id, workspace_id, function, revision, activation_id, invocation_key, attempt_id, workflow_id, run_id, activity_id, trace_id, span_id |
| workflow worker | tenant_id, workspace_id, function, revision, activation_id, invocation_key, workflow_id, run_id, activity_id, trace_id, span_id |

## Intake

Reject missing, invalid or none authentication. Scope must come only from the
listed source. Span attributes, resource attributes and all other payload fields
are forbidden scope sources.

| Input | Authentication | Scope source |
| --- | --- | --- |
| worker | per-attempt execution credential (ctr-execution-credential) | Only the verified per-attempt execution credential. |
| internal writer | platform service identity (ctr-platform-service-identity) | Only the verified platform service identity, with acceptance limited to its allowed tenant set. |
| gateway OTLP receiver | gateway service identity | Only the Falcone-written admission record for the invocation, looked up by trace id. Drop telemetry if no record exists. |

- The worker completes its final flush before returning the result.
- Acknowledge batches only after they are durable.
- Store by tenant, workspace and activation in PostgreSQL, with overflow to SeaweedFS.

## Retrieval

| Query | Scope and lookup |
| --- | --- |
| log | Verified tenant and authorized workspace. |
| result | Verified tenant and authorized workspace. |
| trace | Verified tenant and authorized workspace. Lookup by activation only. Reject caller-supplied trace and span identifiers as lookup keys. |

Reject cross-tenant queries. Queries for sibling workspaces in the verified
tenant require explicit authorization for the sibling workspace.

## Destinations

| Setting | Policy |
| --- | --- |
| Export destination | intake only |
| Ambient OTEL_* | ignore |
| Tenant data on stdout | forbidden |
| Forwarding default | none |
