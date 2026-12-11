# Backend-neutral runtime status model

| Contract metadata | Value |
| --- | --- |
| Contract ID | ctr-runtime-status-model |
| Version | 1 |
| Provider | functions-api |
| Consumer | falcone-serverless:API-03.t2 and later API-03 tasks |

## Scope and compatibility

This contract defines a logical runtime status for an authorized tenant's revision.
It generalizes the readiness, bounded failure reporting, and durable cleanup rules
in [the managed-Knative status contract](../reference/architecture/knative-runtime-status.md).
It does not replace that API or copy its backend-specific vocabulary. Runtime
readiness and deployment progress are separate from invocation success.

Consumers pin the contract ID and integer version. Changes to states, transitions,
field semantics, visibility, or reason classifications require a new version once
consumers have pinned this version; publish a superseding version rather than
silently changing the pinned definition.

Concrete controller conditions, ctr-pool-status-report mapping, transport, OpenAPI,
console rendering, and retry controls are outside this contract. API-03.t2 must
specify a finite freshness threshold and authoritative input ordering for its
mapping. This contract does not invent a numeric threshold or backend conditions.

## States and allowed transitions

The state vocabulary consists of exactly `disabled`, `unavailable`, `deploying`,
`active`, and `deletion_pending`.

| State | Entry condition | Allowed next states |
| --- | --- | --- |
| `disabled` | Fresh authoritative evidence says execution is intentionally disabled by configuration or policy, including revoked OCI authorization or a blocked base. | `unavailable`, `deploying`, `deletion_pending` |
| `unavailable` | Required input is missing, stale, invalid, or cannot establish readiness; or a deployment/runtime failure prevents readiness. | `disabled`, `deploying`, `active`, `deletion_pending` |
| `deploying` | Fresh evidence confirms an authorized deployment or replacement is in progress and the requested revision is not yet ready. | `disabled`, `unavailable`, `active`, `deletion_pending` |
| `active` | Fresh evidence confirms the requested revision is ready and its execution policy permits serving. Idle or zero allocated capacity alone does not disprove readiness. | `disabled`, `unavailable`, `deploying`, `deletion_pending` |
| `deletion_pending` | A deletion request has been durably accepted and cleanup obligations remain unverified or incomplete. | `unavailable`, `disabled` |

Any transition not listed is invalid. Repeated observations of the same state are
idempotent updates, not transitions. An initial observation may enter any state
only when its entry condition is satisfied. `disabled` to `deploying` requires
policy/configuration to permit deployment again. Recovery from `unavailable` to
`active` requires fresh readiness evidence for the requested revision, never a
cached success. `deletion_pending` to `disabled` is permitted only for a retained
status record after all cleanup obligations are verified complete. Removing a
fully deleted logical record is terminal absence, not a sixth state.

Missing or stale required input always yields `unavailable`, never a guessed
state or the last known successful state. The same applies during cleanup: retain
the durable deletion intent while the reported state is `unavailable`. Once fresh
evidence returns, outstanding deletion intent forces `deletion_pending` before
any serving state; it cannot be canceled by a readiness report. A known policy
block with fresh input yields `disabled`; missing or stale input cannot establish
that block. For fresh evidence, pending deletion takes precedence over policy
blocks, which take precedence over deployment and readiness.

## Fields and visibility

These tables are the complete v1 field inventory. Objects are closed: consumers
must not forward undeclared fields. Required fields are always present; nullable
fields use JSON null when unknown or inapplicable. Times are UTC RFC 3339 strings.
Identifiers are opaque logical identifiers belonging to the authorized scope,
never backend object names. No field permits arbitrary backend payloads.

| Field | Visibility | Type and semantics |
| --- | --- | --- |
| `contract_id` | tenant-visible | Required string, always `ctr-runtime-status-model`. |
| `contract_version` | tenant-visible | Required integer, always `1`. |
| `revision_id` | tenant-visible | Required identifier for the caller-authorized revision. |
| `runtime_mode` | tenant-visible | Required nullable enum: `wasm` or `oci`; null if authoritative mode is unknown. This is execution mode, not installer/provider mode. |
| `state` | tenant-visible | Required enum from the five states above. |
| `observed_at` | tenant-visible | Required nullable time of the authoritative observation; null for missing input. Never refreshed merely by reading a cached report. |
| `last_transition_at` | tenant-visible | Required nullable time of the last known state change; null if unknown. |
| `reason` | tenant-visible | Required nullable enum from the failure table below; null when no failure or policy block applies. |
| `progress` | tenant-visible | Required nullable object defined below; null when current progress cannot be established. |
| `deletion_requested_at` | tenant-visible | Required nullable time of durable deletion acceptance; retained through outages until final removal or completed retained status. |
| `diagnostics` | operator-only | Optional object defined below, omitted entirely from tenant views. |

`progress` describes the requested revision only. It is not a percentage of
cluster work and must not aggregate resources belonging to other tenants.

| Field | Visibility | Type and semantics |
| --- | --- | --- |
| `progress.phase` | tenant-visible | Required enum within progress: `queued`, `preparing`, `starting`, `verifying`, `ready`, or `cleanup`. These are progress phases, not runtime states. |
| `progress.completed_steps` | tenant-visible | Required nonnegative integer for completed logical deployment or cleanup steps in the current attempt. |
| `progress.total_steps` | tenant-visible | Required positive integer or null if the total is unknown; never less than completed steps when known. |
| `progress.updated_at` | tenant-visible | Required time of the progress observation. |
| `diagnostics.backend` | operator-only | Optional bounded backend identifier. |
| `diagnostics.source_observed_at` | operator-only | Optional nullable source report timestamp. |
| `diagnostics.namespace` | operator-only | Optional namespace identifier. |
| `diagnostics.pod_names` | operator-only | Optional array of pod identifiers. |
| `diagnostics.node_names` | operator-only | Optional array of node identifiers. |
| `diagnostics.kubernetes_conditions` | operator-only | Optional array of sanitized condition summaries as strings, with no embedded objects. |
| `diagnostics.cleanup_obligation_ids` | operator-only | Optional array of durable cleanup obligation identifiers. |

For `active`, progress, if present, has phase `ready`. For `deletion_pending`, it
has phase `cleanup`. Other phases describe deployment. Counters may reset for a
new attempt; they are not monotonic across retries. An outage must not fabricate
progress or completion; return null progress when its evidence is unavailable.

Every tenant-visible value must contain no other-tenant resources and no cluster
internals, including namespaces, pod names, node names, Kubernetes conditions,
backend endpoints, or raw exceptions. Failure explanations use the bounded reason
catalog; clients can render accessible localized text without exposing raw source
messages. Unknown source reasons normalize to `status_invalid`, never passthrough.

Tenant reads require authorization for the revision's tenant and workspace before
lookup results are exposed. A denied read reveals no status or resource existence.
Operator-only fields are returned only through a separately authorized operator
view, with explicit platform-trusted authorization and scope enforcement. Tenant
credentials or a client-supplied operator flag cannot select that view. Even
operator diagnostics exclude secrets and credentials and remain access-scoped.

## Failure reasons

This catalog is exhaustive for v1. Every reason has a retry classification.
Retryable means reconciliation may succeed without changing revision inputs or
policy once a transient dependency recovers; it does not authorize a retry API or
promise success. Non-retryable means the same request must not be automatically
retried unchanged: corrected inputs, configuration, or authorization are required.
A null reason is not a failure reason.

| Reason | Classification | Meaning |
| --- | --- | --- |
| `runtime_disabled` | non-retryable | Configuration intentionally disables execution. |
| `status_missing` | retryable | Required authoritative input is absent. |
| `status_stale` | retryable | Required authoritative input exceeds the mapping's freshness threshold. |
| `status_invalid` | non-retryable | Input is malformed, unsupported, or has an unknown reason; producer/mapping correction is required. |
| `runtime_unreachable` | retryable | Runtime dependency cannot currently be reached. |
| `capacity_unavailable` | retryable | Deployment is waiting for usable capacity. |
| `deployment_timeout` | retryable | Deployment did not become ready within its budget. |
| `cleanup_unavailable` | retryable | Cleanup cannot currently execute or verify completion. |
| `cleanup_not_authorized` | non-retryable | Cleanup requires authorization repair; retain its obligation. |
| `oci_not_authorized` | non-retryable | OCI authorization is absent or revoked. |
| `image_rejected` | non-retryable | Image fails the platform's acceptance policy. |
| `image_unavailable` | retryable | An accepted image cannot currently be fetched. |
| `container_start_failed` | non-retryable | Revision container cannot start; repair image or configuration. |
| `contract_probe_failed` | non-retryable | Revision fails the execution contract probe. |
| `base_not_visible` | non-retryable | Selected base is not visible to the authorized scope; disclose no base metadata. |
| `base_disabled` | non-retryable | Selected base is disabled by policy. |
| `base_retired` | non-retryable | Selected base is retired and requires replacement. |

With fresh evidence and no pending deletion, a revision blocked by
`oci_not_authorized`, `base_not_visible`, `base_disabled`, or `base_retired` maps to
`disabled` with that reason. Other deployment/runtime failures yield `unavailable`
when they prevent readiness. Transient waiting may remain `deploying` with a
retryable reason while fresh evidence confirms deployment is progressing. Cleanup
failures retain `deletion_pending` when fresh cleanup evidence exists; missing or
stale evidence instead yields `unavailable` with the corresponding status reason.
Reason classification never overrides the freshness or deletion precedence rules.

## Durable deletion and recovery

Deletion acceptance durably records the intent and cleanup obligations together
before acknowledging `deletion_pending`. Repeated deletes reuse those obligations;
cleanup is idempotent and repeated execution cannot delete unrelated resources or
create duplicate obligations. Logical ownership metadata remains available to
its authorized scope until cleanup is verified complete.

An outage, process restart, exhausted retry, or non-retryable failure never clears
an obligation or implies successful deletion. Recovery resumes outstanding cleanup
from durable state automatically once dependencies and any required authorization
are restored. Every destructive action must verify ownership and guard against
replacement races; an already absent owned resource counts as complete only after
authoritative absence verification. A timeout, denied lookup, or unreachable
backend is not proof of absence.

Finalize only when every obligation is verified complete. Then remove the logical
record, or retain it as `disabled` with null reason and null progress according to
the consuming API's retention policy. The deleted revision must never become
`active` or `deploying` again; a new deployment uses a new logical identity.
