# Backend-neutral runtime status model

| Contract metadata | Value |
| --- | --- |
| Contract ID | ctr-runtime-status-model |
| Version | 1 |
| Provider | functions-api |

## Scope and compatibility

This contract defines the status of one authorized tenant/workspace runtime
resource or revision, independent of its execution backend. Consumers pin the
contract ID and integer version. Publish a superseding version for changes to
states, transitions, fields, visibility, or reason semantics after consumers pin
this version; do not silently edit the pinned contract.

The model generalizes the fail-closed readiness, bounded reasons, separate
operator authorization, and durable outage cleanup in the
[managed-Knative status contract](../reference/architecture/knative-runtime-status.md).
It does not replace that API or equate its `ready`, `unverified`, or `degraded`
values with additional states here. Concrete mappings from
`ctr-pool-status-report`, freshness thresholds, API routes, console presentation,
retry controls, and controller report formats belong to later tasks.

## Visibility and fields

Authorize the tenant, workspace, and resource before evaluating or returning
status. Missing and foreign resources must preserve the same tenant-safe access
outcome; status must not reveal their existence. Tenant-visible values describe
only the caller's authorized resource. No tenant-visible value may contain
another tenant's resource, namespace, pod name, node name, Kubernetes condition,
backend endpoint, raw log, exception, credential, or infrastructure identifier.

Operator-only fields are returned only through a **separately authorized operator
view**, with verified platform trust and scope. A tenant role or a copied operator
role name is insufficient. Never embed operator fields in a tenant response, even
as null placeholders. Operator authorization does not permit disclosure of secrets.

The tables below exhaustively define the payload fields. Unknown fields are not
part of version 1. Dotted names describe nested fields, not literal JSON keys.
Required fields are always present; nullable fields use null when unknown.
Timestamps are UTC RFC 3339 strings. Identifiers are opaque product identifiers,
never derived from infrastructure names.

| Field | Visibility | Type and semantics |
| --- | --- | --- |
| `contract_id` | tenant-visible | Required constant `ctr-runtime-status-model`. |
| `version` | tenant-visible | Required integer `1`. |
| `resource_id` | tenant-visible | Required identifier of the authorized logical resource. |
| `revision_id` | tenant-visible | Required nullable identifier of its selected revision. |
| `runtime_mode` | tenant-visible | Required nullable enum `wasm` or `oci`; selected execution mode, not backend/provider mode. Null if not known from authoritative configuration. |
| `state` | tenant-visible | Required enum from the five states below. |
| `observed_at` | tenant-visible | Required nullable timestamp of the last valid observation; never refreshed merely by reading a cached report. |
| `last_transition_at` | tenant-visible | Required nullable timestamp when the published state last changed; null if unknown. |
| `progress` | tenant-visible | Required nullable object containing only the progress fields below; null when current progress is unknown or inapplicable. |
| `progress.phase` | tenant-visible | Required enum within a non-null progress object: `queued`, `preparing`, `starting`, `verifying`, or `complete`. These are progress phases, not runtime states. |
| `progress.completed_steps` | tenant-visible | Required nullable non-negative integer of completed logical deployment steps. |
| `progress.total_steps` | tenant-visible | Required nullable positive integer total; both counts are null if not measurable, otherwise completed is at most total. |
| `progress.updated_at` | tenant-visible | Required timestamp of this progress observation. |
| `failure` | tenant-visible | Required nullable object containing only the failure fields below; null when no failure is known. |
| `failure.reason` | tenant-visible | Required enum within a non-null failure object, from the reason table below. |
| `failure.retryable` | tenant-visible | Required boolean fixed by the reason table, never inferred from raw backend text. |
| `operator` | operator-only | Optional object containing only the operator fields below; omitted entirely from tenant responses. |
| `operator.backend` | operator-only | Optional bounded backend/provider identifier. |
| `operator.source_observed_at` | operator-only | Optional nullable timestamp of the underlying input observation. |
| `operator.freshness_limit_seconds` | operator-only | Optional positive integer age limit used by the mapping. |
| `operator.cleanup_obligation_id` | operator-only | Optional opaque durable cleanup obligation identifier. |
| `operator.cleanup_attempts` | operator-only | Optional non-negative integer count of cleanup attempts. |
| `operator.next_retry_at` | operator-only | Optional nullable timestamp of scheduled recovery work. |

No free-form failure message or diagnostic extension is defined. Clients can
localize the bounded reason codes into accessible explanations without parsing
infrastructure text. Infrastructure diagnostics require a separate operator
contract; this contract does not expose raw Kubernetes conditions in either view.

## States and allowed transitions

These are exactly the five runtime states. A repeated observation of the same
state is allowed and is not a transition. **Any transition not listed is invalid.**
Transitions require fresh authoritative evidence for the same resource and
selected revision. A revision change resets progress; observations for an older
revision cannot establish readiness for the selected revision.

| State | Entry condition | Allowed next states |
| --- | --- | --- |
| `disabled` | Fresh authoritative configuration or policy intentionally prevents execution. Includes revoked OCI authorization or a blocked base, with the corresponding reason below. | `unavailable`, `deploying`, `deletion_pending` |
| `unavailable` | Required input is missing, stale, invalid, conflicting, or reports inability to serve without known ongoing deployment. Readiness cannot be established. | `disabled`, `deploying`, `active`, `deletion_pending` |
| `deploying` | Fresh evidence confirms accepted deployment work for the selected revision, which is not yet verified ready. | `disabled`, `unavailable`, `active`, `deletion_pending` |
| `active` | Fresh evidence confirms the selected revision is ready to accept execution under current authorization and policy. | `disabled`, `unavailable`, `deploying`, `deletion_pending` |
| `deletion_pending` | An authorized delete has durably recorded cleanup intent and owned-resource cleanup is not yet verified complete. | `unavailable` |

A missing or stale input **yields `unavailable`, never a guessed state**, even if
the last known state was active, disabled, deploying, or deletion_pending.
Use `input_missing` or `input_stale` respectively; do not present cached progress
as current (`progress` is null). A mapper must define and document a finite
freshness threshold and authoritative input requirements; version 1 does not
prescribe a backend polling interval. Invalid or conflicting input also fails
closed. A fresh policy block takes precedence over deployment/readiness evidence.

Deletion intent is durable and takes precedence over execution states when
current evidence is available. If loss of input changes deletion_pending to
unavailable, recovery can return only to deletion_pending while cleanup intent
exists. It cannot reactivate the resource. The other outgoing transitions from
unavailable apply only when no deletion intent exists. Completion removes the
logical resource after verified cleanup; absence is not a sixth runtime state.

## Deployment progress and failures

Progress counts logical steps for the selected deployment, never replicas, pods,
nodes, or shared capacity. During deploying, report only observed progress;
unknown progress is null, not an invented percentage. Active may report
`complete` with equal known counts, or null. Disabled and deletion_pending use
null progress. Unavailable may retain fresh progress only when independently
verified for the selected revision; missing/stale input always clears it.

Every failure reason and its retry classification is listed below. `retryable`
means automatic reconciliation may succeed with unchanged desired configuration
after recovery; it does not authorize a retry operation. `non-retryable` means
policy, configuration, authorization, or revision changes are required before
retrying. Failure is orthogonal to state, not an additional state. A blocked
deployment must not remain deploying after work has stopped: use unavailable,
or disabled for a policy block. Success clears failure.

| Reason | Classification (`failure.retryable`) | Meaning |
| --- | --- | --- |
| `runtime_disabled` | non-retryable (`false`) | Execution is intentionally disabled by configuration. |
| `input_missing` | retryable (`true`) | Required authoritative input is absent. |
| `input_stale` | retryable (`true`) | Required input exceeds the mapping's freshness limit. |
| `input_invalid` | non-retryable (`false`) | Input is malformed, conflicting, or unsupported; repair the producer/configuration. |
| `runtime_unreachable` | retryable (`true`) | Runtime communication is temporarily unavailable. |
| `capacity_unavailable` | retryable (`true`) | Execution capacity is temporarily unavailable. |
| `deployment_failed` | non-retryable (`false`) | Deployment cannot proceed with the selected revision/configuration. |
| `cleanup_unavailable` | retryable (`true`) | Owned-resource cleanup is temporarily blocked by a dependency outage. |
| `cleanup_blocked` | non-retryable (`false`) | Cleanup requires authorization/configuration repair or an ownership conflict to be resolved. |
| `oci_not_authorized` | non-retryable (`false`) | OCI execution authorization is missing or revoked; the revision is disabled. |
| `image_rejected` | non-retryable (`false`) | Image validation or execution policy rejects the selected image. |
| `image_unavailable` | retryable (`true`) | The accepted image is temporarily unavailable for retrieval. |
| `container_start_failed` | non-retryable (`false`) | The selected container cannot start with its configured image/settings. |
| `contract_probe_failed` | non-retryable (`false`) | The revision fails the required execution contract probe. |
| `base_not_visible` | non-retryable (`false`) | The selected base is not authorized for this resource; disclose no base identity or catalog details. |
| `base_disabled` | non-retryable (`false`) | Policy has disabled the selected base. |
| `base_retired` | non-retryable (`false`) | The selected base is retired and requires replacement. |

A revision blocked by revoked OCI authorization maps to disabled with
`oci_not_authorized`. A blocked base maps to disabled with `base_not_visible`,
`base_disabled`, or `base_retired` as appropriate. These rules apply to deployment
and previously active revisions. `runtime_mode` follows the OCI/base-catalog
amendment (ADR 0010); it conveys no image reference or hidden catalog resource.

## Durable deletion and outage recovery

Accept deletion only after atomically recording logical deletion intent and
creating or reusing its durable, owner-scoped cleanup obligation. Repeated delete
requests reuse the obligation and cannot create duplicate cleanup work. Retain
the logical record for honest authorized status reads until cleanup completes.
Do not treat acceptance of deletion as proof that runtime resources are absent.

Cleanup is **idempotent and resumes after recovery**, including process restarts
and backend/control-plane outages. Persist the obligation independently of status
observations. Workers reconcile only resources proven to belong to that obligation's
tenant, workspace, and logical resource, and protect against replacement/ownership
races. Already-absent owned resources count as cleaned up only after authoritative
absence verification. Transport errors, authorization errors, and unknown ownership
are not evidence of absence.

Retryable cleanup failures retain the obligation for bounded retries after recovery.
Non-retryable cleanup failures retain it for repair and then resume the same
obligation; they never discard deletion intent. A fresh observation remains
deletion_pending with the appropriate cleanup reason while blocked. If required
input becomes missing/stale, expose unavailable as above without dropping the
obligation. Finalize logical deletion only after all owned cleanup is verified
complete. Status reads perform no mutation and do not themselves trigger retries.
