# Analysis jobs API contract

| Field | Value |
| --- | --- |
| Contract ID | ctr-analysis-jobs-api |
| Version | 1 |
| Provider | functions-api |

Version 1 is never edited in place. Breaking changes ship as version 2 alongside version 1.

## Rules

| Rule ID | Rule |
| --- | --- |
| AJ-SUBMIT-DURABLE | The submit response returns job_id only after acceptance reaches durable commit. |
| AJ-SCOPE-DERIVED | Tenant and workspace come only from verified identity. No request field carries tenant_id or workspace_id. |
| AJ-SCOPE-AUTHZ | The status, progress and cancel operations are authorized against the scope recorded at submit. A different scope gets not_found, so job existence is not revealed across tenants. |
| AJ-DURATION | max_runtime is set per profile and runtime mode, and is independent of HTTP and WebSocket connection deadlines. A client disconnect does not cancel the job. |
| AJ-RESTART | restart_policy is exactly one of resume_from_checkpoint or restart_from_beginning. If last_checkpoint_ref is null, status reports restart_from_beginning and recovery_restarts_computation=true, and states that work and side effects may repeat. |
| AJ-CANCEL | Cancellation states are exactly cancel_requested, cancel_acknowledged and cancel_uncertain. |

## Submit request fields

- profile
- runtime_mode
- restart_policy
- input_ref
- idempotency_key

Execution updates may come from the Wasm worker or the OCI shim. The sender is identified by the execution credential, never by a field.
