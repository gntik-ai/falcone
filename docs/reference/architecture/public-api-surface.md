# Public API Surface

Version: v1 (header 2026-03-26, OpenAPI 1.23.0)

## Product API vs native passthrough

This document describes the supported product API under `/v1/*`.

Native operator passthrough routes under `/_native/*` are documented separately in `docs/reference/architecture/gateway-authentication-and-passthrough.md` and are intentionally not part of the normal product surface.

## Versioning strategy

- The URI major version remains pinned at /v1 while additive evolution is announced through the X-API-Version header.
- Gateway QoS, request hardening, and response-envelope improvements may add optional metadata and response codes within v1 when they preserve current semantics and authorization boundaries.
- Generated family contracts and the route catalog must be refreshed from the unified contract on every published change.
- Breaking request/response, authentication, or authorization changes require a new URI family such as /v2 and an explicit coexistence window.
- Deprecated routes remain cataloged with a sunset marker until the replacement family is published and documented.
- Gateway routing, family contracts, and published docs must all advertise the same deprecation and removal dates.

## Shared HTTP conventions

- URI prefix: `/v1`
- Discovery route: `/v1/platform/route-catalog`
- Required headers: X-API-Version, X-Correlation-Id
- Gateway correlation continuity: X-Correlation-Id is preserved end-to-end and may be backfilled for downstream continuity when recovery requires it.
- Idempotency header for mutations: Idempotency-Key
- Idempotency replay header: X-Idempotency-Replayed
- Pagination: page[after] + page[size]
- Filter prefix: `filter[...]`
- Error schema: `ErrorResponse` with required fields status, code, message, detail, requestId, correlationId, timestamp, resource
- Retryable gateway statuses: 429, 502, 503, 504

## Gateway protection matrix

| Family | QoS profile | Validation profile | Max body bytes | Timeout profile | Retry profile |
| --- | --- | --- | ---: | --- | --- |
| auth | auth_control | auth_control | 131072 | control_plane | mutations |
| events | event_gateway | event_gateway | 262144 | event_gateway | mutations |
| flows | provisioning | provisioning | 1048576 | provisioning | mutations |
| functions | provisioning | provisioning | 1048576 | provisioning | mutations |
| iam | tenant_control | tenant_control | 262144 | control_plane | mutations |
| mcp | provisioning | provisioning | 1048576 | provisioning | mutations |
| metrics | observability | observability | 65536 | observability | safe_reads |
| mongo | provisioning | provisioning | 1048576 | provisioning | mutations |
| mongo-capture-tenant-summary | realtime | realtime | 131072 | realtime | mutations |
| mongo-captures | realtime | realtime | 131072 | realtime | mutations |
| pg-capture-tenant-summary | realtime | realtime | 131072 | realtime | mutations |
| pg-captures | realtime | realtime | 131072 | realtime | mutations |
| platform | platform_control | platform_control | 262144 | control_plane | mutations |
| postgres | provisioning | provisioning | 1048576 | provisioning | mutations |
| storage | provisioning | provisioning | 1048576 | provisioning | mutations |
| tenants | tenant_control | tenant_control | 262144 | control_plane | mutations |
| websockets | realtime | realtime | 131072 | realtime | mutations |
| workspaces | workspace_control | workspace_control | 262144 | control_plane | mutations |
| realtime | realtime_sse | realtime_sse | 1024 | realtime | mutations |
| plans | platform_control | platform_control | 262144 | control_plane | mutations |
| quota-dimensions | platform_control | platform_control | 262144 | control_plane | mutations |
| tenant-plan | tenant_control | tenant_control | 262144 | control_plane | mutations |
| console | platform_control | platform_control | 262144 | control_plane | mutations |
| async-operation-query | tenant_control | tenant_control | 262144 | control_plane | mutations |

## Families

## Auth

Console login, signup, activation, password recovery, and contextual authorization decisions.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/auth/access-checks` | workspace | authorization_decision | Resolve a contextual authorization decision under the auth family |
| POST | `/v1/auth/login-sessions` | platform | auth_session | Authenticate a console operator with username/password and mint the SPA session envelope. |
| DELETE | `/v1/auth/login-sessions/{sessionId}` | platform | auth_session | Invalidate an active console session and revoke its refresh lifecycle. |
| POST | `/v1/auth/login-sessions/{sessionId}/refresh` | platform | auth_session | Rotate the console access token set from a refresh token without replaying username/password. |
| POST | `/v1/auth/password-recovery-requests` | platform | password_recovery | Start password recovery for a console operator without leaking whether the account exists. |
| POST | `/v1/auth/password-recovery-requests/{recoveryRequestId}/confirmations` | platform | password_recovery | Confirm a password-reset token and return the next status view for the console account. |
| POST | `/v1/auth/signups` | platform | console_signup | Create a self-service console signup and return whether activation is automatic or pending approval. |
| GET | `/v1/auth/signups/{registrationId}` | platform | console_signup | Inspect the current signup registration status for pending activation, activation, or rejection messaging. |
| POST | `/v1/auth/signups/{registrationId}/activation-decisions` | platform | console_signup | Approve or reject a pending self-service signup as a platform superadmin workflow. |
| GET | `/v1/auth/signups/policy` | platform | signup_policy | Resolve the effective self-service signup mode across global, environment, and plan overrides. |
| GET | `/v1/auth/status-views/{statusViewId}` | platform | account_status_view | Resolve the canonical status-screen copy and next actions for console auth edge states. |

## Events

Workspace-scoped event topics with controlled HTTP publish, SSE delivery, replay windows, and audit-friendly gateway semantics.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/events/topics` | workspace | topic | Submit a workspace-scoped Kafka topic governance request with managed naming, ACL isolation, and quota-aware provisioning |
| DELETE | `/v1/events/topics/{resourceId}` | workspace | topic | Delete one workspace-scoped Kafka topic |
| GET | `/v1/events/topics/{resourceId}` | workspace | topic | Fetch one workspace-scoped Kafka topic contract with naming, ACL, isolation, quota, and KRaft governance metadata |
| GET | `/v1/events/topics/{resourceId}/access` | workspace | topic_acl | Fetch one Kafka topic access policy with workspace-scoped ACL bindings and service-account isolation |
| PUT | `/v1/events/topics/{resourceId}/access` | workspace | topic_acl | Update one Kafka topic access policy with managed ACL convergence and service-account isolation |
| GET | `/v1/events/topics/{resourceId}/metadata` | workspace | topic_metadata | Fetch topic partitions, lag, retention, and compaction metadata when provider APIs and policy allow visibility |
| POST | `/v1/events/topics/{resourceId}/publish` | workspace | event_publication | Publish one event through the HTTP event gateway without exposing native Kafka clients |
| GET | `/v1/events/topics/{resourceId}/stream` | workspace | event_stream | Consume one topic through the HTTP SSE event gateway with replay and backpressure hints |
| POST | `/v1/events/workspaces/{workspaceId}/bridges` | workspace | event_bridge | Register a workspace-scoped managed event bridge from PostgreSQL, MongoDB, storage, OpenWhisk, or IAM into Kafka |
| GET | `/v1/events/workspaces/{workspaceId}/bridges/{bridgeId}` | workspace | event_bridge | Fetch the normalized state for one managed event bridge |
| GET | `/v1/events/workspaces/{workspaceId}/inventory` | workspace | event_inventory | Fetch one workspace Kafka topic inventory with naming, ACL, quota, and KRaft governance visibility |
| GET | `/v1/events/workspaces/{workspaceId}/topics` | workspace | events | List topics in a workspace |
| POST | `/v1/events/workspaces/{workspaceId}/topics` | workspace | events | Create a workspace topic |
| GET | `/v1/events/workspaces/{workspaceId}/topics/{topic}/messages` | workspace | events | Read a bounded page of workspace topic messages |
| POST | `/v1/events/workspaces/{workspaceId}/topics/{topic}/publish` | workspace | events | Publish a message to a workspace topic |

## Flows

Workspace-scoped workflow definition, schedule, execution, event, and trigger management backed by the Temporal workflow engine.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/flow-hooks/{hookId}` | workspace | flow_webhook | Start a published flow using a signed public address |
| GET | `/v1/flows/workspaces/{workspaceId}/executions/{executionId}/events` | workspace | flow_execution | Stream flow execution events |
| GET | `/v1/flows/workspaces/{workspaceId}/flows` | workspace | flow_definition | List workflow definitions for one workspace |
| POST | `/v1/flows/workspaces/{workspaceId}/flows` | workspace | flow_definition | Create or import a workflow definition for one workspace |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}` | workspace | flow_definition | Get flow |
| PATCH | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}` | workspace | flow_definition | Update flow |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions` | workspace | flow_execution | List flow executions |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}` | workspace | flow_execution | Get flow execution |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/cancellations` | workspace | flow_execution | Cancel flow execution |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/retries` | workspace | flow_execution | Retry or continue a flow execution |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/signals/{signalName}` | workspace | flow_execution | Signal flow execution |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule` | workspace | flow_schedule | Get flow schedule |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/pause` | workspace | flow_schedule | Pause flow schedule |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/resume` | workspace | flow_schedule | Resume flow schedule |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/trigger` | workspace | flow_schedule | Trigger flow schedule |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/validate` | workspace | flow_definition | Validate flow |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/versions` | workspace | flow_definition | Publish flow version |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks` | workspace | flow_webhook | List flow webhook addresses and latest delivery results |
| GET | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}` | workspace | flow_webhook | Get flow webhook address and latest delivery result |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/pause` | workspace | flow_webhook | Pause a flow webhook |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/resume` | workspace | flow_webhook | Resume a flow webhook |
| POST | `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/rotate-secret` | workspace | flow_webhook | Rotate a flow webhook secret with ten minutes of overlap |
| GET | `/v1/flows/workspaces/{workspaceId}/schedules` | workspace | flow_schedule | List flow schedules |
| GET | `/v1/flows/workspaces/{workspaceId}/task-types` | workspace | flow_task_type | List flow task types |

## Functions

Workspace-scoped OpenWhisk-governed serverless package, trigger, rule, action, and inventory contracts routed by the gateway.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/functions/actions` | workspace | function_action | Submit one workspace-scoped function action provisioning request with governed source, runtime, execution, and policy inputs |
| DELETE | `/v1/functions/actions/{resourceId}` | workspace | function_action | Delete one governed function action and its managed exposure bindings from the workspace serverless context |
| GET | `/v1/functions/actions/{resourceId}` | workspace | function_action | Fetch one governed function action with normalized source, execution, policy, and trigger state |
| PATCH | `/v1/functions/actions/{resourceId}` | workspace | function_action | Update one governed function action without exposing native namespace, subject, or unrestricted provider administration |
| GET | `/v1/functions/actions/{resourceId}/activations` | workspace | function_activation | List cursor-paginated activation summaries for one governed function action with a total count |
| GET | `/v1/functions/actions/{resourceId}/activations/{activationId}` | workspace | function_activation | Fetch one activation summary for a governed function action |
| GET | `/v1/functions/actions/{resourceId}/activations/{activationId}/logs` | workspace | function_activation_log | Fetch redacted activation logs for one governed function action execution when policy allows it |
| POST | `/v1/functions/actions/{resourceId}/activations/{activationId}/rerun` | workspace | function_invocation | Request one governed rerun for an existing function activation when the action policy permits it |
| GET | `/v1/functions/actions/{resourceId}/activations/{activationId}/result` | workspace | function_activation_result | Fetch the result envelope for one governed function action activation when policy allows it |
| GET | `/v1/functions/actions/{resourceId}/definition-export` | workspace | function_definition_export | Export one governed function action definition for bounded workspace-safe import/export workflows |
| POST | `/v1/functions/actions/{resourceId}/invocations` | workspace | function_invocation | Invoke one governed function action directly through the control-plane abstraction |
| POST | `/v1/functions/actions/{resourceId}/rollback` | workspace | function_rollback | Request rollback of one governed function action to a prior immutable version |
| GET | `/v1/functions/actions/{resourceId}/versions` | workspace | function_version | List immutable versions for one governed function action within its tenant and workspace lifecycle scope |
| GET | `/v1/functions/workspaces/{workspaceId}/actions` | workspace | function_action | List governed function actions for one workspace including runtime, source, policy, and exposure summaries |
| POST | `/v1/functions/workspaces/{workspaceId}/definition-imports` | workspace | function_definition_import | Import one governed function action definition into the same workspace scope with collision and visibility policy enforcement |
| GET | `/v1/functions/workspaces/{workspaceId}/inventory` | workspace | function_inventory | Fetch one workspace OpenWhisk serverless inventory with logical namespace, subject, package, trigger, and rule visibility |
| POST | `/v1/functions/workspaces/{workspaceId}/package-definition-imports` | workspace | function_definition_import | Import one governed function package definition into the same workspace scope with collision and visibility policy enforcement |
| GET | `/v1/functions/workspaces/{workspaceId}/packages/{packageName}/definition-export` | workspace | function_definition_export | Export one governed function package definition for bounded workspace-safe import/export workflows |
| GET | `/v1/functions/workspaces/{workspaceId}/secrets` | workspace | function_workspace_secret | List workspace-scoped governed function secrets without exposing secret material |
| POST | `/v1/functions/workspaces/{workspaceId}/secrets` | workspace | function_workspace_secret | Create a workspace-scoped governed function secret with a write-only value payload |
| DELETE | `/v1/functions/workspaces/{workspaceId}/secrets/{secretName}` | workspace | function_workspace_secret | Delete a workspace-scoped governed function secret without disclosing secret material |
| GET | `/v1/functions/workspaces/{workspaceId}/secrets/{secretName}` | workspace | function_workspace_secret | Get metadata for one workspace-scoped governed function secret without exposing its value |
| PUT | `/v1/functions/workspaces/{workspaceId}/secrets/{secretName}` | workspace | function_workspace_secret | Replace a workspace-scoped governed function secret while keeping the secret value write-only |

## IAM

Tenant-scoped IAM administration for Keycloak realms, clients, roles, scopes, and users through normalized BaaS contracts.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/iam/realms` | tenant | iam_realm | List managed IAM realms through the normalized BaaS surface |
| POST | `/v1/iam/realms` | tenant | iam_realm | Create one managed IAM realm with normalized validation and audit semantics |
| DELETE | `/v1/iam/realms/{realmId}` | tenant | iam_realm | Delete one managed IAM realm through the asynchronous control-plane surface |
| GET | `/v1/iam/realms/{realmId}` | tenant | iam_realm | Fetch one managed IAM realm |
| PUT | `/v1/iam/realms/{realmId}` | tenant | iam_realm | Replace the mutable IAM realm settings exposed by the BaaS contract |
| GET | `/v1/iam/realms/{realmId}/clients` | workspace | iam_client | List managed clients inside one IAM realm |
| POST | `/v1/iam/realms/{realmId}/clients` | workspace | iam_client | Create one managed client inside a tenant realm |
| DELETE | `/v1/iam/realms/{realmId}/clients/{clientId}` | workspace | iam_client | Delete one managed IAM client |
| GET | `/v1/iam/realms/{realmId}/clients/{clientId}` | workspace | iam_client | Fetch one managed IAM client |
| PUT | `/v1/iam/realms/{realmId}/clients/{clientId}` | workspace | iam_client | Replace the mutable settings of one managed IAM client |
| PATCH | `/v1/iam/realms/{realmId}/clients/{clientId}/status` | workspace | iam_client | Activate or deactivate one managed IAM client |
| GET | `/v1/iam/realms/{realmId}/groups` | tenant | iam_group | List managed realm groups |
| POST | `/v1/iam/realms/{realmId}/groups` | tenant | iam_group | Create one managed realm group |
| GET | `/v1/iam/realms/{realmId}/groups/{groupId}/members` | tenant | iam_group_membership | List managed IAM users that belong to one realm group |
| GET | `/v1/iam/realms/{realmId}/roles` | tenant | iam_role | List managed realm roles |
| POST | `/v1/iam/realms/{realmId}/roles` | tenant | iam_role | Create one managed realm role |
| DELETE | `/v1/iam/realms/{realmId}/roles/{roleName}` | tenant | iam_role | Delete one managed realm role |
| GET | `/v1/iam/realms/{realmId}/roles/{roleName}` | tenant | iam_role | Fetch one managed realm role |
| PUT | `/v1/iam/realms/{realmId}/roles/{roleName}` | tenant | iam_role | Replace the mutable settings of one managed realm role |
| GET | `/v1/iam/realms/{realmId}/scopes` | tenant | iam_scope | List managed client scopes inside one realm |
| POST | `/v1/iam/realms/{realmId}/scopes` | tenant | iam_scope | Create one managed client scope |
| DELETE | `/v1/iam/realms/{realmId}/scopes/{scopeName}` | tenant | iam_scope | Delete one managed client scope |
| GET | `/v1/iam/realms/{realmId}/scopes/{scopeName}` | tenant | iam_scope | Fetch one managed client scope |
| PUT | `/v1/iam/realms/{realmId}/scopes/{scopeName}` | tenant | iam_scope | Replace the mutable settings of one managed client scope |
| PATCH | `/v1/iam/realms/{realmId}/status` | tenant | iam_realm | Activate or deactivate one managed IAM realm |
| GET | `/v1/iam/realms/{realmId}/users` | tenant | iam_user | List managed IAM users inside one realm |
| POST | `/v1/iam/realms/{realmId}/users` | tenant | iam_user | Create one managed IAM user with optional bootstrap credentials, attributes, roles, and groups |
| DELETE | `/v1/iam/realms/{realmId}/users/{iamUserId}` | tenant | iam_user | Delete one managed IAM user |
| GET | `/v1/iam/realms/{realmId}/users/{iamUserId}` | tenant | iam_user | Fetch one managed IAM user |
| PUT | `/v1/iam/realms/{realmId}/users/{iamUserId}` | tenant | iam_user | Replace the mutable settings of one managed IAM user |
| POST | `/v1/iam/realms/{realmId}/users/{iamUserId}/credential-resets` | tenant | iam_user | Reset one managed IAM user password or required actions without exposing provider-native payloads |
| GET | `/v1/iam/realms/{realmId}/users/{iamUserId}/groups` | tenant | iam_group_membership | List realm groups assigned to one managed IAM user |
| DELETE | `/v1/iam/realms/{realmId}/users/{iamUserId}/groups/{groupId}` | tenant | iam_group_membership | Remove one managed IAM user from a realm group |
| PUT | `/v1/iam/realms/{realmId}/users/{iamUserId}/groups/{groupId}` | tenant | iam_group_membership | Add one managed IAM user to a realm group |
| DELETE | `/v1/iam/realms/{realmId}/users/{iamUserId}/role-assignments` | tenant | iam_role_assignment | Remove realm roles from one managed IAM user |
| POST | `/v1/iam/realms/{realmId}/users/{iamUserId}/role-assignments` | tenant | iam_role_assignment | Assign realm roles to one managed IAM user |
| GET | `/v1/iam/realms/{realmId}/users/{iamUserId}/roles` | tenant | iam_role_assignment | List realm roles assigned to one managed IAM user |
| PATCH | `/v1/iam/realms/{realmId}/users/{iamUserId}/status` | tenant | iam_user | Activate or deactivate one managed IAM user |
| GET | `/v1/iam/tenant-roles` | tenant | iam_custom_role | List tenant-authored custom RBAC roles scoped to the caller |
| POST | `/v1/iam/tenant-roles` | tenant | iam_custom_role | Create a tenant-authored custom RBAC role bounded by the creator's permissions |
| DELETE | `/v1/iam/tenant-roles/{roleId}` | tenant | iam_custom_role | Soft-delete a tenant custom RBAC role and trigger effective-permissions recalculation |
| GET | `/v1/iam/tenant-roles/{roleId}` | tenant | iam_custom_role | Fetch one tenant custom RBAC role scoped to the caller's tenant |
| PUT | `/v1/iam/tenant-roles/{roleId}` | tenant | iam_custom_role | Replace a tenant custom RBAC role's bound actions with the same validation as create |
| GET | `/v1/iam/tenants/{tenantId}/activity` | tenant | tenant | Query actor-rich IAM lifecycle activity for one tenant. |
| GET | `/v1/iam/workspaces/{workspaceId}/activity` | workspace | workspace | Query actor-rich IAM lifecycle activity for one workspace context. |

## MCP

Workspace-scoped MCP server publishing, version curation, and tool-call mediation through the control-plane executor.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/mcp/workspaces/{workspaceId}/servers` | workspace | mcp_server | List MCP servers for one workspace |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers` | workspace | mcp_server | Create an MCP server draft for one workspace |
| DELETE | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}` | workspace | mcp_server | Delete a hosted MCP server or durably defer cleanup during a Knative outage |
| GET | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}` | workspace | mcp_server | Read one tenant-scoped hosted MCP server and its runtime dependency state |
| GET | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/audit` | workspace | mcp_audit_event | Read tenant-scoped hosted MCP audit events and dependency readiness |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/curations` | workspace | mcp_server_curation | Curate the generated tools for one hosted MCP server |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/rpc` | workspace | mcp_jsonrpc | Dispatch one JSON-RPC request or notification to a hosted MCP server |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/tool-calls` | workspace | mcp_tool_call | Invoke a published hosted MCP tool |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/versions` | workspace | mcp_server_version | Publish and deploy a hosted MCP server version |
| POST | `/v1/mcp/workspaces/{workspaceId}/servers/{serverId}/versions/{version}/approval` | workspace | mcp_server_version | Approve and activate a hosted MCP server version |

## Metrics

Workspace-scoped usage, quota, gateway-stream, and observability series exposed through the unified gateway.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/metrics/tenants/{tenantId}/audit-correlations/{correlationId}` | tenant | tenant_audit_correlation | Retrieve one tenant-scoped end-to-end audit correlation trace |
| POST | `/v1/metrics/tenants/{tenantId}/audit-exports` | tenant | tenant_audit_export | Preview a bounded tenant-scoped audit export with masking metadata |
| GET | `/v1/metrics/tenants/{tenantId}/audit-records` | tenant | tenant_audit_record | Query tenant-scoped audit records through the unified observability surface |
| GET | `/v1/metrics/tenants/{tenantId}/overview` | tenant | tenant_quota_usage_view | Fetch one tenant-scoped quota usage overview with provisioning-state detail through the unified observability surface |
| GET | `/v1/metrics/tenants/{tenantId}/quotas` | tenant | tenant_quota_posture | Fetch one tenant-scoped quota posture through the unified observability surface |
| GET | `/v1/metrics/tenants/{tenantId}/series` | tenant | metrics | Read a tenant metric series |
| GET | `/v1/metrics/tenants/{tenantId}/usage` | tenant | tenant_usage_snapshot | Fetch one tenant-scoped usage consumption snapshot through the unified observability surface |
| GET | `/v1/metrics/workspaces/{workspaceId}/audit-correlations/{correlationId}` | workspace | workspace_audit_correlation | Retrieve one workspace-scoped end-to-end audit correlation trace |
| POST | `/v1/metrics/workspaces/{workspaceId}/audit-exports` | workspace | workspace_audit_export | Preview a bounded workspace-scoped audit export with masking metadata |
| GET | `/v1/metrics/workspaces/{workspaceId}/audit-records` | workspace | workspace_audit_record | Query workspace-scoped audit records through the unified observability surface |
| GET | `/v1/metrics/workspaces/{workspaceId}/event-dashboards` | workspace | event_dashboard | Fetch workspace-scoped Kafka bridge and trigger dashboard widgets |
| GET | `/v1/metrics/workspaces/{workspaceId}/gateway-streams` | workspace | gateway_stream_metrics | Fetch gateway publish, connection, lag, and backpressure metrics for one workspace |
| GET | `/v1/metrics/workspaces/{workspaceId}/kafka-topics` | workspace | kafka_topic_metrics | Fetch topic throughput, lag, retention, compaction, bridge, and trigger metrics for one workspace |
| GET | `/v1/metrics/workspaces/{workspaceId}/overview` | workspace | workspace_quota_usage_view | Fetch one workspace-scoped quota usage overview through the unified observability surface |
| GET | `/v1/metrics/workspaces/{workspaceId}/quotas` | workspace | workspace_quota_posture | Fetch one workspace-scoped quota posture through the unified observability surface |
| GET | `/v1/metrics/workspaces/{workspaceId}/series` | workspace | metric_series | Fetch one workspace metric series window through the unified metrics family |
| GET | `/v1/metrics/workspaces/{workspaceId}/usage` | workspace | workspace_usage_snapshot | Fetch one workspace-scoped usage consumption snapshot through the unified observability surface |

## Mongo

Workspace-scoped document database control, discovery, and tenant-safe Data API routes exposed through the public gateway. Includes document CRUD, validated query controls, bounded bulk write, controlled aggregation, JSON import/export, topology-aware transactions, change-stream bridge registration, and collection-validation-aware mutation semantics.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/mongo/databases` | workspace | mongo_database | List tenant-owned MongoDB logical databases through the normalized administrative surface |
| POST | `/v1/mongo/databases` | workspace | mongo_database | Create one tenant-owned MongoDB logical database with naming, quota, and isolation guardrails |
| DELETE | `/v1/mongo/databases/{databaseName}` | workspace | mongo_database | Delete one tenant-owned MongoDB logical database through the bounded administrative surface |
| GET | `/v1/mongo/databases/{databaseName}` | workspace | mongo_database | Fetch one normalized MongoDB database contract including dbStats projection |
| GET | `/v1/mongo/databases/{databaseName}/collections` | workspace | mongo_collection | List normalized MongoDB collections for one tenant-owned logical database |
| POST | `/v1/mongo/databases/{databaseName}/collections` | workspace | mongo_collection | Create one MongoDB collection with bounded validation, capped, time-series, and index configuration |
| DELETE | `/v1/mongo/databases/{databaseName}/collections/{collectionName}` | workspace | mongo_collection | Delete one MongoDB collection through the bounded administrative surface |
| GET | `/v1/mongo/databases/{databaseName}/collections/{collectionName}` | workspace | mongo_collection | Fetch one normalized MongoDB collection contract |
| PUT | `/v1/mongo/databases/{databaseName}/collections/{collectionName}` | workspace | mongo_collection | Update one MongoDB collection through the bounded administrative surface |
| GET | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes` | workspace | mongo_index | List normalized MongoDB indexes for one managed collection |
| POST | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes` | workspace | mongo_index | Create one MongoDB index with bounded TTL, partial filter, and rebuild metadata |
| DELETE | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes/{indexName}` | workspace | mongo_index | Delete one MongoDB index from a managed collection |
| GET | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes/{indexName}` | workspace | mongo_index | Fetch one normalized MongoDB index contract |
| PUT | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes/{indexName}` | workspace | mongo_index | Update one MongoDB index definition with bounded structural metadata |
| POST | `/v1/mongo/databases/{databaseName}/collections/{collectionName}/indexes/{indexName}/rebuild` | workspace | mongo_index | Request one controlled MongoDB index rebuild with explicit approval evidence |
| GET | `/v1/mongo/databases/{databaseName}/users` | workspace | mongo_user | List normalized MongoDB users for one tenant-owned logical database |
| POST | `/v1/mongo/databases/{databaseName}/users` | workspace | mongo_user | Create one MongoDB user with secret-indirected credentials and bounded role bindings |
| DELETE | `/v1/mongo/databases/{databaseName}/users/{mongoUserName}` | workspace | mongo_user | Delete one MongoDB user through the bounded administrative surface |
| GET | `/v1/mongo/databases/{databaseName}/users/{mongoUserName}` | workspace | mongo_user | Fetch one normalized MongoDB user contract |
| PUT | `/v1/mongo/databases/{databaseName}/users/{mongoUserName}` | workspace | mongo_user | Update one MongoDB user through the bounded administrative surface |
| POST | `/v1/mongo/databases/{databaseName}/users/{mongoUserName}/role-bindings` | workspace | mongo_role_binding | Assign one bounded MongoDB role binding to a tenant-owned user |
| DELETE | `/v1/mongo/databases/{databaseName}/users/{mongoUserName}/role-bindings/{roleBindingId}` | workspace | mongo_role_binding | Revoke one bounded MongoDB role binding from a tenant-owned user |
| GET | `/v1/mongo/databases/{databaseName}/views` | workspace | mongo_view | List normalized MongoDB views inside one managed database |
| POST | `/v1/mongo/databases/{databaseName}/views` | workspace | mongo_view | Create one MongoDB view with a bounded read-only aggregation pipeline |
| DELETE | `/v1/mongo/databases/{databaseName}/views/{viewName}` | workspace | mongo_view | Delete one MongoDB view from a managed database |
| GET | `/v1/mongo/databases/{databaseName}/views/{viewName}` | workspace | mongo_view | Fetch one normalized MongoDB view contract |
| PUT | `/v1/mongo/databases/{databaseName}/views/{viewName}` | workspace | mongo_view | Update one MongoDB view pipeline while preserving read-only safeguards |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/aggregations` | workspace | mongo_data_aggregation | Execute one controlled MongoDB aggregation pipeline with tenant-aware stage injection and bounded planner limits |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/bulk/write` | workspace | mongo_data_bulk | Execute one bounded MongoDB bulk write request with configurable operation-count and payload-size limits |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/change-streams` | workspace | mongo_data_change_stream | Register one topology-aware MongoDB change-stream bridge request for gateway-managed realtime delivery |
| GET | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents` | workspace | mongo_data_documents | List workspace-scoped MongoDB documents with validated JSON filters, projection, deterministic sorting, and cursor pagination |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents` | workspace | mongo_data_documents | Insert one tenant-scoped MongoDB document while preserving collection validation and logical tenant segregation |
| DELETE | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents/{documentId}` | workspace | mongo_data_document | Delete one tenant-scoped MongoDB document by identifier |
| GET | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents/{documentId}` | workspace | mongo_data_document | Fetch one tenant-scoped MongoDB document by identifier with optional projection |
| PATCH | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents/{documentId}` | workspace | mongo_data_document | Apply one bounded partial-update document against one tenant-scoped MongoDB document |
| PUT | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents/{documentId}` | workspace | mongo_data_document | Replace one tenant-scoped MongoDB document with full collection-validation-aware payload checks |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/exports` | workspace | mongo_data_export | Export one bounded JSON document set from a MongoDB collection with restore-ready manifest metadata |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/imports` | workspace | mongo_data_import | Import one bounded JSON document batch into a MongoDB collection with validation-first restore semantics |
| GET | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/credentials` | workspace | mongo_data_credential | List scoped MongoDB Data API credentials for one logical database |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/credentials` | workspace | mongo_data_credential | Create one scoped MongoDB Data API credential limited to declared database and collection scope |
| DELETE | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/credentials/{credentialId}` | workspace | mongo_data_credential | Revoke one scoped MongoDB Data API credential |
| GET | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/credentials/{credentialId}` | workspace | mongo_data_credential | Fetch one scoped MongoDB Data API credential definition without reissuing the secret value |
| POST | `/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/transactions` | workspace | mongo_data_transaction | Execute one topology-aware MongoDB multi-collection transaction with bounded tenant-safe document operations |
| GET | `/v1/mongo/workspaces/{workspaceId}/inventory` | workspace | mongo_inventory | Fetch the persisted MongoDB administrative inventory projection for one workspace |
| GET | `/v1/mongo/workspaces/{workspaceId}/templates` | workspace | mongo_template | List MongoDB collection onboarding templates for one workspace |
| POST | `/v1/mongo/workspaces/{workspaceId}/templates` | workspace | mongo_template | Create one MongoDB collection onboarding template with bounded defaults and variables |
| DELETE | `/v1/mongo/workspaces/{workspaceId}/templates/{templateId}` | workspace | mongo_template | Delete one MongoDB collection onboarding template from a workspace |
| GET | `/v1/mongo/workspaces/{workspaceId}/templates/{templateId}` | workspace | mongo_template | Fetch one MongoDB collection onboarding template for a workspace |
| PUT | `/v1/mongo/workspaces/{workspaceId}/templates/{templateId}` | workspace | mongo_template | Update one MongoDB collection onboarding template for a workspace |

## Mongo Capture Tenant Summary

Tenant-scoped MongoDB change-capture summary surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/realtime/tenants/{tenantId}/mongo-captures/summary` | tenant | mongo_capture_summary | List active MongoDB change stream captures across tenant workspaces |

## Mongo Captures

Workspace-scoped MongoDB change-capture enablement and listing surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/realtime/workspaces/{workspaceId}/mongo-captures` | workspace | mongo_capture_config | List MongoDB change stream captures for one workspace |
| POST | `/v1/realtime/workspaces/{workspaceId}/mongo-captures` | workspace | mongo_capture_config | Enable MongoDB change stream capture for one workspace collection |

## Pg Capture Tenant Summary

Tenant-scoped PostgreSQL change-capture summary surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/tenants/{tenantId}/pg-captures/summary` | tenant | pg_capture_summary | List active PostgreSQL CDC captures across tenant workspaces |

## Pg Captures

Workspace-scoped PostgreSQL change-capture enablement and listing surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/workspaces/{workspaceId}/pg-captures` | workspace | pg_capture_config | List PostgreSQL CDC captures for one workspace |
| POST | `/v1/workspaces/{workspaceId}/pg-captures` | workspace | pg_capture_config | Enable PostgreSQL CDC capture for one workspace table |

## Platform

Cross-tenant platform governance, catalog, and operator discovery surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/platform/billing/usage` | platform | billing_usage_record | List billing usage records |
| GET | `/v1/platform/billing/usage/{tenantId}` | platform | billing_usage_record | List billing usage records for one tenant |
| POST | `/v1/platform/deployment-profiles` | platform | deployment_profile | Submit a deployment profile write request |
| GET | `/v1/platform/deployment-profiles/{deploymentProfileId}` | platform | deployment_profile | Fetch one deployment profile |
| POST | `/v1/platform/plans` | platform | plan | Submit a commercial plan write request |
| GET | `/v1/platform/plans/{planId}` | platform | plan | Fetch one commercial plan |
| POST | `/v1/platform/plans/{planId}/quota-policies` | platform | plan | Submit a quota policy write request |
| GET | `/v1/platform/plans/{planId}/quota-policies/{quotaPolicyId}` | platform | plan | Fetch one quota policy |
| POST | `/v1/platform/provider-capabilities` | platform | provider_capability | Submit a provider capability write request |
| GET | `/v1/platform/provider-capabilities/{providerCapabilityId}` | platform | provider_capability | Fetch one provider capability record |
| GET | `/v1/platform/route-catalog` | platform | route_catalog | List public gateway routes and filter them by family, scope, resource type, method, audience, or visibility |
| GET | `/v1/platform/runtime/knative` | platform | knative_runtime_status | Read the installation-wide Knative runtime mode and sanitized readiness status |
| GET | `/v1/platform/secrets/{domain}/{secretName}/consumer-status` | platform | secret_metadata | Read secret consumer propagation status |
| GET | `/v1/platform/secrets/{domain}/{secretName}/history` | platform | secret_metadata | Read secret rotation history |
| POST | `/v1/platform/secrets/{domain}/{secretName}/rotate` | platform | secret_metadata | Rotate a secret with a grace period |
| POST | `/v1/platform/secrets/{domain}/{secretName}/versions/{vaultVersion}/revoke` | platform | secret_metadata | Soft delete a secret version |
| GET | `/v1/platform/storage/provider` | platform | storage_provider | Inspect the active storage provider abstraction and common capability manifest |
| GET | `/v1/platform/topology/regions` | platform | topology_region | List the supported data residency regions for tenant provisioning |
| POST | `/v1/platform/users` | platform | platform_user | Submit a canonical platform user write request under the platform family |
| GET | `/v1/platform/users/{userId}` | platform | platform_user | Fetch one canonical platform user entity under the platform family |
| GET | `/v1/secrets/inventory` | platform | secret_metadata | List authorized secret metadata and current version state without secret material |

## Postgres

Workspace- and tenant-aware PostgreSQL control, structural administration, inventory, and Data API routes exposed through safe BaaS contracts. Includes CRUD/query, bulk ops, import/export, scoped credentials, saved queries, stable endpoints, workspace-scoped RPC routines, and a restricted admin SQL channel.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/postgres/databases` | tenant | postgres_database | List tenant-scoped PostgreSQL databases exposed by the bounded administrative surface |
| POST | `/v1/postgres/databases` | tenant | postgres_database | Create one tenant-scoped PostgreSQL database when the placement profile supports database-per-tenant administration |
| DELETE | `/v1/postgres/databases/{databaseName}` | tenant | postgres_database | Delete one tenant-scoped PostgreSQL database through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}` | tenant | postgres_database | Fetch one tenant-scoped PostgreSQL database contract |
| PUT | `/v1/postgres/databases/{databaseName}` | tenant | postgres_database | Update one tenant-scoped PostgreSQL database through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/extensions` | workspace | postgres_extension | List authorized PostgreSQL extensions for one managed database |
| POST | `/v1/postgres/databases/{databaseName}/extensions` | workspace | postgres_extension | Enable one authorized PostgreSQL extension for a managed database |
| DELETE | `/v1/postgres/databases/{databaseName}/extensions/{extensionName}` | workspace | postgres_extension | Disable one authorized PostgreSQL extension for a managed database |
| GET | `/v1/postgres/databases/{databaseName}/extensions/{extensionName}` | workspace | postgres_extension | Fetch one authorized PostgreSQL extension record for a managed database |
| PUT | `/v1/postgres/databases/{databaseName}/extensions/{extensionName}` | workspace | postgres_extension | Update one authorized PostgreSQL extension record for a managed database |
| GET | `/v1/postgres/databases/{databaseName}/schemas` | workspace | postgres_schema | List workspace-scoped PostgreSQL schemas inside one managed database |
| POST | `/v1/postgres/databases/{databaseName}/schemas` | workspace | postgres_schema | Create one workspace-scoped PostgreSQL schema inside a managed database |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}` | workspace | postgres_schema | Delete one workspace-scoped PostgreSQL schema through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}` | workspace | postgres_schema | Fetch one workspace-scoped PostgreSQL schema contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}` | workspace | postgres_schema | Update one workspace-scoped PostgreSQL schema through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/functions` | workspace | postgres_function | List workspace-scoped tenant-exposed PostgreSQL functions inside one managed schema |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/functions` | workspace | postgres_function | Create one workspace-scoped tenant-exposed PostgreSQL function inside a managed schema |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/functions/{routineName}` | workspace | postgres_function | Delete one workspace-scoped PostgreSQL function through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/functions/{routineName}` | workspace | postgres_function | Fetch one workspace-scoped PostgreSQL function contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/functions/{routineName}` | workspace | postgres_function | Update one workspace-scoped PostgreSQL function through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/materialized-views` | workspace | postgres_materialized_view | List workspace-scoped PostgreSQL materialized views inside one managed schema |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/materialized-views` | workspace | postgres_materialized_view | Create one workspace-scoped PostgreSQL materialized view inside a managed schema |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/materialized-views/{viewName}` | workspace | postgres_materialized_view | Delete one workspace-scoped PostgreSQL materialized view through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/materialized-views/{viewName}` | workspace | postgres_materialized_view | Fetch one workspace-scoped PostgreSQL materialized view contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/materialized-views/{viewName}` | workspace | postgres_materialized_view | Update one workspace-scoped PostgreSQL materialized view through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/procedures` | workspace | postgres_procedure | List workspace-scoped tenant-exposed PostgreSQL procedures inside one managed schema |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/procedures` | workspace | postgres_procedure | Create one workspace-scoped tenant-exposed PostgreSQL procedure inside a managed schema |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/procedures/{routineName}` | workspace | postgres_procedure | Delete one workspace-scoped PostgreSQL procedure through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/procedures/{routineName}` | workspace | postgres_procedure | Fetch one workspace-scoped PostgreSQL procedure contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/procedures/{routineName}` | workspace | postgres_procedure | Update one workspace-scoped PostgreSQL procedure through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables` | workspace | postgres_table | List workspace-scoped PostgreSQL tables inside one managed schema |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables` | workspace | postgres_table | Create one workspace-scoped PostgreSQL table inside a managed schema |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}` | workspace | postgres_table | Delete one workspace-scoped PostgreSQL table through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}` | workspace | postgres_table | Fetch one workspace-scoped PostgreSQL table contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}` | workspace | postgres_table | Update one workspace-scoped PostgreSQL table through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/columns` | workspace | postgres_column | List workspace-scoped PostgreSQL columns inside one managed table |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/columns` | workspace | postgres_column | Create one workspace-scoped PostgreSQL column inside a managed table |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/columns/{columnName}` | workspace | postgres_column | Delete one workspace-scoped PostgreSQL column through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/columns/{columnName}` | workspace | postgres_column | Fetch one workspace-scoped PostgreSQL column contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/columns/{columnName}` | workspace | postgres_column | Update one workspace-scoped PostgreSQL column through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/constraints` | workspace | postgres_constraint | List workspace-scoped PostgreSQL constraints inside one managed table |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/constraints` | workspace | postgres_constraint | Create one workspace-scoped PostgreSQL constraint inside a managed table |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/constraints/{constraintName}` | workspace | postgres_constraint | Delete one workspace-scoped PostgreSQL constraint through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/constraints/{constraintName}` | workspace | postgres_constraint | Fetch one workspace-scoped PostgreSQL constraint contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/constraints/{constraintName}` | workspace | postgres_constraint | Update one workspace-scoped PostgreSQL constraint through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/indexes` | workspace | postgres_index | List workspace-scoped PostgreSQL indexes inside one managed table |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/indexes` | workspace | postgres_index | Create one workspace-scoped PostgreSQL index inside a managed table |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/indexes/{indexName}` | workspace | postgres_index | Delete one workspace-scoped PostgreSQL index through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/indexes/{indexName}` | workspace | postgres_index | Fetch one workspace-scoped PostgreSQL index contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/indexes/{indexName}` | workspace | postgres_index | Update one workspace-scoped PostgreSQL index through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies` | workspace | postgres_policy | List declarative PostgreSQL row-level-security policies for one managed table |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies` | workspace | postgres_policy | Create one declarative PostgreSQL row-level-security policy for a managed table |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies/{policyName}` | workspace | postgres_policy | Delete one declarative PostgreSQL row-level-security policy for a managed table |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies/{policyName}` | workspace | postgres_policy | Fetch one declarative PostgreSQL row-level-security policy for a managed table |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies/{policyName}` | workspace | postgres_policy | Update one declarative PostgreSQL row-level-security policy for a managed table |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/security` | workspace | postgres_table_security | Fetch the effective PostgreSQL row-level-security posture for one managed table |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/security` | workspace | postgres_table_security | Update the PostgreSQL row-level-security posture for one managed table |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/views` | workspace | postgres_view | List workspace-scoped PostgreSQL views inside one managed schema |
| POST | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/views` | workspace | postgres_view | Create one workspace-scoped PostgreSQL view inside a managed schema |
| DELETE | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/views/{viewName}` | workspace | postgres_view | Delete one workspace-scoped PostgreSQL view through the bounded administrative surface |
| GET | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/views/{viewName}` | workspace | postgres_view | Fetch one workspace-scoped PostgreSQL view contract |
| PUT | `/v1/postgres/databases/{databaseName}/schemas/{schemaName}/views/{viewName}` | workspace | postgres_view | Update one workspace-scoped PostgreSQL view through the bounded administrative surface |
| POST | `/v1/postgres/instances` | workspace | database | Submit a workspace-scoped PostgreSQL instance provisioning request through the unified postgres family |
| GET | `/v1/postgres/instances/{resourceId}` | workspace | database | Fetch one workspace-scoped PostgreSQL instance contract under the postgres family |
| GET | `/v1/postgres/roles` | workspace | postgres_role | List workspace-scoped PostgreSQL roles through the normalized administrative surface |
| POST | `/v1/postgres/roles` | workspace | postgres_role | Create one workspace-scoped PostgreSQL role through the bounded administrative surface |
| DELETE | `/v1/postgres/roles/{postgresRoleName}` | workspace | postgres_role | Delete one workspace-scoped PostgreSQL role through the bounded administrative surface |
| GET | `/v1/postgres/roles/{postgresRoleName}` | workspace | postgres_role | Fetch one workspace-scoped PostgreSQL role contract |
| PUT | `/v1/postgres/roles/{postgresRoleName}` | workspace | postgres_role | Update one workspace-scoped PostgreSQL role through the bounded administrative surface |
| GET | `/v1/postgres/users` | workspace | postgres_user | List workspace-scoped PostgreSQL users through the normalized administrative surface |
| POST | `/v1/postgres/users` | workspace | postgres_user | Create one workspace-scoped PostgreSQL user through the bounded administrative surface |
| DELETE | `/v1/postgres/users/{postgresUserName}` | workspace | postgres_user | Delete one workspace-scoped PostgreSQL user through the bounded administrative surface |
| GET | `/v1/postgres/users/{postgresUserName}` | workspace | postgres_user | Fetch one workspace-scoped PostgreSQL user contract |
| PUT | `/v1/postgres/users/{postgresUserName}` | workspace | postgres_user | Update one workspace-scoped PostgreSQL user through the bounded administrative surface |
| POST | `/v1/postgres/workspaces/{workspaceId}/admin/{databaseName}/sql` | workspace | postgres_admin_sql | Preview or execute one restricted administrative PostgreSQL SQL statement outside the public data API channel |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/credentials` | workspace | postgres_data_credential | List scoped PostgreSQL Data API credentials for one logical database |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/credentials` | workspace | postgres_data_credential | Create one scoped PostgreSQL Data API credential limited to declared logical database, schema, table, routine, saved-query, or endpoint scope |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/credentials/{credentialId}` | workspace | postgres_data_credential | Revoke one scoped PostgreSQL Data API credential |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/credentials/{credentialId}` | workspace | postgres_data_credential | Fetch one scoped PostgreSQL Data API credential definition without reissuing the secret value |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/endpoints` | workspace | postgres_data_endpoint | List stable PostgreSQL endpoints backed by saved queries, views, or routines |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/endpoints` | workspace | postgres_data_endpoint | Create one stable PostgreSQL endpoint backed by a saved query, view, or routine |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/endpoints/{endpointId}` | workspace | postgres_data_endpoint | Delete one stable PostgreSQL endpoint definition |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/endpoints/{endpointId}` | workspace | postgres_data_endpoint | Fetch one stable PostgreSQL endpoint definition |
| PATCH | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/endpoints/{endpointId}` | workspace | postgres_data_endpoint | Update one stable PostgreSQL endpoint definition |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/published/{endpointSlug}` | workspace | postgres_data_endpoint | Invoke one stable PostgreSQL endpoint backed by a saved query, view, or routine |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries` | workspace | postgres_data_saved_query | List reusable PostgreSQL saved queries for one logical database |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries` | workspace | postgres_data_saved_query | Create one reusable PostgreSQL saved query with stable response options and parameter bindings |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries/{savedQueryId}` | workspace | postgres_data_saved_query | Delete one reusable PostgreSQL saved query definition |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries/{savedQueryId}` | workspace | postgres_data_saved_query | Fetch one reusable PostgreSQL saved query definition |
| PATCH | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries/{savedQueryId}` | workspace | postgres_data_saved_query | Update one reusable PostgreSQL saved query definition |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries/{savedQueryId}/execute` | workspace | postgres_data_saved_query | Execute one reusable PostgreSQL saved query with optional count and pagination metadata |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/rpc/{routineName}` | workspace | postgres_data_rpc | Execute one reusable PostgreSQL function as an RPC-style data endpoint with parameter binding |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/bulk/delete` | workspace | postgres_data_bulk | Delete multiple PostgreSQL rows in one bounded bulk request with configurable limits and shared RLS enforcement |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/bulk/insert` | workspace | postgres_data_bulk | Insert multiple PostgreSQL rows in one bounded bulk request with configurable limits and shared RLS enforcement |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/bulk/update` | workspace | postgres_data_bulk | Update multiple PostgreSQL rows in one bounded bulk request with configurable limits and shared RLS enforcement |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/exports` | workspace | postgres_data_transfer | Export PostgreSQL rows in JSON or CSV with optional count metadata and restore-friendly validation hints |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/imports` | workspace | postgres_data_transfer | Import PostgreSQL rows in JSON or CSV while preserving validation, restore, and traceability expectations |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows` | workspace | postgres_data_rows | List rows from one workspace-scoped PostgreSQL table with filters, projection, ordering, pagination, and controlled one-hop relations |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows` | workspace | postgres_data_rows | Insert one row into one workspace-scoped PostgreSQL table while preserving effective-role, grants, and RLS guardrails |
| POST | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows/bulk/insert` | workspace | postgres_data_bulk | Bulk insert postgres rows |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows/by-primary-key` | workspace | postgres_data_row | Delete one PostgreSQL row by primary-key selector while preserving effective-role, grants, and RLS guardrails |
| GET | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows/by-primary-key` | workspace | postgres_data_row | Fetch one PostgreSQL row by primary-key selector with optional projection and controlled one-hop relations |
| PATCH | `/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows/by-primary-key` | workspace | postgres_data_row | Update one PostgreSQL row by primary-key selector while preserving effective-role, grants, and RLS guardrails |
| GET | `/v1/postgres/workspaces/{workspaceId}/grants` | workspace | postgres_grant | List effective PostgreSQL grants for one workspace inventory projection |
| POST | `/v1/postgres/workspaces/{workspaceId}/grants` | workspace | postgres_grant | Create one declarative PostgreSQL privilege grant for a workspace-managed object |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/grants/{grantId}` | workspace | postgres_grant | Delete one declarative PostgreSQL privilege grant for a workspace-managed object |
| GET | `/v1/postgres/workspaces/{workspaceId}/grants/{grantId}` | workspace | postgres_grant | Fetch one declarative PostgreSQL privilege grant for a workspace-managed object |
| PUT | `/v1/postgres/workspaces/{workspaceId}/grants/{grantId}` | workspace | postgres_grant | Update one declarative PostgreSQL privilege grant for a workspace-managed object |
| GET | `/v1/postgres/workspaces/{workspaceId}/inventory` | workspace | postgres_inventory | Fetch the persisted PostgreSQL administrative inventory projection for one workspace |
| GET | `/v1/postgres/workspaces/{workspaceId}/templates` | workspace | postgres_template | List PostgreSQL database and schema onboarding templates for one workspace |
| POST | `/v1/postgres/workspaces/{workspaceId}/templates` | workspace | postgres_template | Create one PostgreSQL database or schema onboarding template for a workspace |
| DELETE | `/v1/postgres/workspaces/{workspaceId}/templates/{templateId}` | workspace | postgres_template | Delete one PostgreSQL database or schema onboarding template for a workspace |
| GET | `/v1/postgres/workspaces/{workspaceId}/templates/{templateId}` | workspace | postgres_template | Fetch one PostgreSQL database or schema onboarding template for a workspace |
| PUT | `/v1/postgres/workspaces/{workspaceId}/templates/{templateId}` | workspace | postgres_template | Update one PostgreSQL database or schema onboarding template for a workspace |
| GET | `/v1/postgres/workspaces/{workspaceId}/types` | workspace | postgres_type | List PostgreSQL types currently allowed for one workspace and target cluster profile |

## Storage

Workspace-scoped object storage discovery, bucket control, and presign-safe surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/storage/audit/coverage` | platform | storage_audit_coverage_report | Get storage audit coverage report |
| GET | `/v1/storage/buckets` | workspace | bucket | List workspace-scoped storage buckets through the unified storage family |
| POST | `/v1/storage/buckets` | workspace | bucket | Submit a workspace-scoped storage bucket provisioning request through the unified storage family |
| DELETE | `/v1/storage/buckets/{resourceId}` | workspace | bucket | Delete one workspace-scoped storage bucket through the unified storage family |
| GET | `/v1/storage/buckets/{resourceId}` | workspace | bucket | Fetch one workspace-scoped storage bucket contract under the storage family |
| GET | `/v1/storage/buckets/{resourceId}/objects` | workspace | bucket_object | List objects stored inside one workspace-scoped storage bucket |
| DELETE | `/v1/storage/buckets/{resourceId}/objects/{objectKey}` | workspace | bucket_object | Delete one object from a workspace-scoped storage bucket |
| GET | `/v1/storage/buckets/{resourceId}/objects/{objectKey}` | workspace | bucket_object | Download one object from a workspace-scoped storage bucket |
| PUT | `/v1/storage/buckets/{resourceId}/objects/{objectKey}` | workspace | bucket_object | Upload or replace one object inside a workspace-scoped storage bucket |
| GET | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/metadata` | workspace | bucket_object | Fetch metadata for one object in a workspace-scoped storage bucket |
| POST | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/multipart` | workspace | bucket_object | Initiate a multipart/resumable upload for a large storage object |
| DELETE | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/multipart/{uploadId}` | workspace | bucket_object | Abort an in-progress multipart upload and clean up its uploaded parts |
| POST | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/multipart/{uploadId}/complete` | workspace | bucket_object | Complete a multipart upload, assembling the object from its uploaded parts |
| PUT | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/multipart/{uploadId}/parts/{partNumber}` | workspace | bucket_object | Upload one part of an in-progress multipart upload |
| POST | `/v1/storage/buckets/{resourceId}/objects/{objectKey}/presign` | workspace | bucket_object | Issue a time-limited, scope-limited presigned URL for one storage object operation |
| GET | `/v1/storage/credentials/rotation-policy` | tenant | storage_credential | Read the tenant storage programmatic-credential rotation policy |
| PUT | `/v1/storage/credentials/rotation-policy` | tenant | storage_credential | Set the tenant storage programmatic-credential rotation policy |
| GET | `/v1/storage/tenants/{tenantId}/usage` | tenant | storage_usage_snapshot | Fetch one tenant-scoped storage usage snapshot aggregated across workspaces |
| GET | `/v1/storage/usage/tenants` | platform | storage_usage_snapshot | List the top tenant storage usage snapshots across the platform |
| GET | `/v1/storage/workspaces/{workspaceId}/audit` | workspace | storage_audit_event | List workspace-scoped storage audit records |
| GET | `/v1/storage/workspaces/{workspaceId}/buckets` | workspace | bucket | List registry buckets for one authorized workspace in bucketName order |
| POST | `/v1/storage/workspaces/{workspaceId}/buckets` | workspace | storage | Create a workspace storage bucket |
| POST | `/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/exports` | workspace | storage_export_manifest | Preview a bounded storage bucket export manifest |
| GET | `/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/exports/{manifestId}` | workspace | storage_export_manifest | Fetch one bounded storage export manifest |
| POST | `/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/imports` | workspace | storage_import_result | Preview a bounded storage bucket import result |
| GET | `/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/usage` | workspace | storage_usage_snapshot | Fetch one bucket-scoped storage usage snapshot |
| GET | `/v1/storage/workspaces/{workspaceId}/credentials` | workspace | storage_credential | List scoped storage programmatic credentials for one workspace |
| POST | `/v1/storage/workspaces/{workspaceId}/credentials` | workspace | storage_credential | Create one scoped storage programmatic credential limited to declared workspace, bucket, and object-prefix scope |
| DELETE | `/v1/storage/workspaces/{workspaceId}/credentials/{credentialId}` | workspace | storage_credential | Revoke one scoped storage programmatic credential |
| GET | `/v1/storage/workspaces/{workspaceId}/credentials/{credentialId}` | workspace | storage_credential | Fetch one scoped storage programmatic credential definition without reissuing the secret value |
| POST | `/v1/storage/workspaces/{workspaceId}/credentials/{credentialId}/rotations` | workspace | storage_credential | Rotate one scoped storage programmatic credential and return the replacement access key pair once |
| GET | `/v1/storage/workspaces/{workspaceId}/usage` | workspace | storage_usage_snapshot | Fetch one workspace-scoped storage usage snapshot with bucket breakdown |

## Tenants

Tenant lifecycle, membership, invitation, quota, and tenant-level capability surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/tenants` | platform | tenant_collection | List tenants with lifecycle, quota, label, placement, and governance filters |
| POST | `/v1/tenants` | tenant | tenant | Submit a canonical tenant write request with governance labels, quotas, and lifecycle controls |
| DELETE | `/v1/tenants/{tenantId}` | tenant | tenant | Logically delete one tenant while preserving retention, auditability, and purge preconditions |
| GET | `/v1/tenants/{tenantId}` | tenant | tenant | Fetch one canonical tenant with governance labels, quotas, retention posture, and export metadata |
| PUT | `/v1/tenants/{tenantId}` | tenant | tenant | Update one canonical tenant including lifecycle, quota, label, and retention governance settings |
| GET | `/v1/tenants/{tenantId}/auth-config` | tenant | tenants | Read tenant login options and social providers |
| PUT | `/v1/tenants/{tenantId}/auth-config` | tenant | tenants | Update tenant login options |
| DELETE | `/v1/tenants/{tenantId}/auth-config/identity-providers/{alias}` | tenant | tenants | Delete a tenant social identity provider |
| PUT | `/v1/tenants/{tenantId}/auth-config/identity-providers/{alias}` | tenant | tenants | Create or update a tenant social identity provider |
| GET | `/v1/tenants/{tenantId}/dashboard` | tenant | tenant_dashboard | Fetch tenant governance dashboard data including quotas, labels, provisioning state, and allowed actions |
| GET | `/v1/tenants/{tenantId}/effective-capabilities` | tenant | tenant_capabilities | Resolve effective capabilities for one tenant |
| POST | `/v1/tenants/{tenantId}/exports` | tenant | tenant_export | Create a recovery-oriented functional configuration export for one tenant |
| PATCH | `/v1/tenants/{tenantId}/iam-access` | tenant | tenant | Suspend or reactivate all tenant-managed IAM access for users and service accounts. |
| GET | `/v1/tenants/{tenantId}/inventory` | tenant | tenant_inventory | Fetch one tenant inventory snapshot covering workspaces, applications, service accounts, and managed resources |
| GET | `/v1/tenants/{tenantId}/invitations` | tenant | invitation | List invitations within the caller's tenant or workspace scope |
| POST | `/v1/tenants/{tenantId}/invitations` | tenant | invitation | Create an expiring single-use invitation and return its proof once |
| GET | `/v1/tenants/{tenantId}/invitations/{invitationId}` | tenant | invitation | Fetch one invitation record |
| POST | `/v1/tenants/{tenantId}/invitations/{invitationId}/acceptance` | tenant | invitation | Consume a body token to create an account or link the authenticated invitee |
| POST | `/v1/tenants/{tenantId}/invitations/{invitationId}/resend` | tenant | invitation | Rotate proof and reset expiry; accepted invitations cannot be resent |
| POST | `/v1/tenants/{tenantId}/invitations/{invitationId}/revocation` | tenant | invitation | Revoke a pending invitation before it is accepted or expires. |
| POST | `/v1/tenants/{tenantId}/memberships` | tenant | tenant_membership | Submit a tenant membership write request |
| GET | `/v1/tenants/{tenantId}/memberships/{tenantMembershipId}` | tenant | tenant_membership | Fetch one tenant membership record |
| POST | `/v1/tenants/{tenantId}/ownership-transfers` | tenant | tenant | Initiate a secure tenant ownership transfer that requires acceptance by the designated target owner. |
| GET | `/v1/tenants/{tenantId}/ownership-transfers/{ownershipTransferId}` | tenant | tenant | Fetch one tenant ownership transfer record. |
| POST | `/v1/tenants/{tenantId}/ownership-transfers/{ownershipTransferId}/acceptance` | tenant | tenant | Accept a pending tenant ownership transfer before it expires. |
| GET | `/v1/tenants/{tenantId}/permission-recalculations/{permissionRecalculationId}` | tenant | tenant | Fetch one tenant-scoped effective-permission recalculation record. |
| GET | `/v1/tenants/{tenantId}/plan` | tenant | tenants | Read a tenant current plan |
| POST | `/v1/tenants/{tenantId}/plan` | tenant | tenants | Assign an active plan to a tenant |
| POST | `/v1/tenants/{tenantId}/purge` | tenant | tenant_purge | Definitively purge one logically deleted tenant after retention and elevated confirmation checks |
| POST | `/v1/tenants/{tenantId}/reactivation` | tenant | tenant | Reactivate one suspended tenant and restore descendant access controls under audit |
| GET | `/v1/tenants/{tenantId}/storage-context` | tenant | tenant_storage_context | Fetch the tenant-scoped logical storage context used for workspace bucket bootstrap. |
| POST | `/v1/tenants/{tenantId}/storage-context/credential-rotations` | tenant | tenant_storage_context | Rotate the active tenant-scoped storage credential reference without recreating the namespace. |
| GET | `/v1/tenants/{tenantId}/users` | tenant | tenants | List tenant users with workspace access |
| POST | `/v1/tenants/{tenantId}/users` | tenant | tenants | Create a user in a tenant realm |
| DELETE | `/v1/tenants/{tenantId}/users/{userId}/workspace-access` | tenant | tenants | Remove a tenant user workspace access |
| PUT | `/v1/tenants/{tenantId}/users/{userId}/workspace-access` | tenant | tenants | Give an existing tenant user workspace access |
| GET | `/v1/tenants/{tenantId}/workflow-jobs/{jobRef}` | tenant | workflow_job | Get one tenant-scoped workflow job status. |
| GET | `/v1/tenants/{tenantId}/workspaces` | tenant | tenants | List workspaces in a tenant |
| POST | `/v1/tenants/{tenantId}/workspaces` | tenant | tenants | Create a workspace in a tenant |

## WebSockets

Realtime websocket session negotiation and channel subscriptions for workspace-scoped event delivery through the gateway.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/websockets/sessions` | workspace | websocket_session | Negotiate one websocket session for gateway-managed topic subscriptions |
| GET | `/v1/websockets/sessions/{sessionId}` | workspace | websocket_session | Fetch one negotiated websocket session descriptor, subscriptions, and backpressure policy |

## Workspaces

Workspace lifecycle, application inventory, workload identities, and managed-resource control surfaces.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/workspaces` | tenant | workspace_collection | List workspaces for one tenant with lifecycle, environment, slug, and display-name filters |
| POST | `/v1/workspaces` | workspace | workspace | Submit a canonical workspace write request under the workspaces family |
| DELETE | `/v1/workspaces/{workspaceId}` | workspace | workspace | Soft-delete one canonical workspace while preserving audit and clone lineage metadata |
| GET | `/v1/workspaces/{workspaceId}` | workspace | workspace | Fetch one canonical workspace entity under the workspaces family |
| PUT | `/v1/workspaces/{workspaceId}` | workspace | workspace | Update one canonical workspace including IAM, lifecycle, and inheritance policy settings |
| GET | `/v1/workspaces/{workspaceId}/api-keys` | workspace | workspace_api_key | List workspace api keys |
| POST | `/v1/workspaces/{workspaceId}/api-keys` | workspace | workspace_api_key | Create workspace api key |
| DELETE | `/v1/workspaces/{workspaceId}/api-keys/{keyId}` | workspace | workspace_api_key | Revoke workspace api key |
| POST | `/v1/workspaces/{workspaceId}/api-keys/{keyId}/rotations` | workspace | workspace_api_key | Rotate workspace api key |
| GET | `/v1/workspaces/{workspaceId}/api-surface` | workspace | workspace_api_surface | Fetch workspace-specific base URLs and application endpoint bindings for external clients |
| GET | `/v1/workspaces/{workspaceId}/applications` | workspace | application | List canonical external applications, authentication flows, and validation status for one workspace |
| POST | `/v1/workspaces/{workspaceId}/applications` | workspace | application | Register an OIDC application and materialize its client in the tenant realm |
| GET | `/v1/workspaces/{workspaceId}/applications/{applicationId}` | workspace | application | Fetch one canonical external application entity under the workspaces family |
| PUT | `/v1/workspaces/{workspaceId}/applications/{applicationId}` | workspace | application | Update one canonical external application including federation, logout, scope, and role settings |
| GET | `/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers` | workspace | application | List federated OIDC and SAML identity providers attached to one external application |
| POST | `/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers` | workspace | application | Create one federated identity provider for an external application |
| GET | `/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers/{providerId}` | workspace | application | Fetch one federated identity provider attached to an external application |
| PUT | `/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers/{providerId}` | workspace | application | Update one federated identity provider including metadata, certificates, and mapper bindings |
| GET | `/v1/workspaces/{workspaceId}/applications/templates` | workspace | application | List starter templates for SPA, confidential backend, and B2B SAML external applications |
| POST | `/v1/workspaces/{workspaceId}/clone` | workspace | workspace | Clone one workspace baseline into a new environment with optional application and credential reset policies |
| GET | `/v1/workspaces/{workspaceId}/database` | workspace | workspaces | Read workspace database metadata |
| POST | `/v1/workspaces/{workspaceId}/database` | workspace | workspaces | Provision a workspace PostgreSQL database |
| POST | `/v1/workspaces/{workspaceId}/database/credential-rotations` | workspace | workspaces | Rotate a dedicated workspace database credential |
| POST | `/v1/workspaces/{workspaceId}/databases` | workspace | workspaces | Provision a workspace database by engine |
| DELETE | `/v1/workspaces/{workspaceId}/databases/{databaseName}` | workspace | workspace_database | Delete one provisioned workspace database |
| GET | `/v1/workspaces/{workspaceId}/docs` | workspace | workspace_docs | Fetch authenticated workspace documentation, service snippets, auth instructions, and custom notes |
| POST | `/v1/workspaces/{workspaceId}/docs/notes` | workspace | workspace_doc_note | Create a custom workspace documentation note |
| DELETE | `/v1/workspaces/{workspaceId}/docs/notes/{noteId}` | workspace | workspace_doc_note | Delete a custom workspace documentation note |
| PUT | `/v1/workspaces/{workspaceId}/docs/notes/{noteId}` | workspace | workspace_doc_note | Update a custom workspace documentation note |
| GET | `/v1/workspaces/{workspaceId}/effective-capabilities` | workspace | workspace_capabilities | Resolve effective capabilities for one workspace |
| PUT | `/v1/workspaces/{workspaceId}/embedding-provider` | workspace | workspace | Configure the workspace embedding provider credential reference |
| GET | `/v1/workspaces/{workspaceId}/functions` | workspace | workspaces | List workspace function definitions |
| POST | `/v1/workspaces/{workspaceId}/functions` | workspace | workspaces | Register a workspace function definition |
| DELETE | `/v1/workspaces/{workspaceId}/functions/{functionId}` | workspace | workspaces | Delete one registered workspace function |
| GET | `/v1/workspaces/{workspaceId}/llm-provider` | workspace | workspace | Read the workspace default llm provider |
| PUT | `/v1/workspaces/{workspaceId}/llm-provider` | workspace | workspace | Configure the workspace llm provider credential reference |
| GET | `/v1/workspaces/{workspaceId}/llm-providers` | workspace | workspace | List the workspace llm provider connections |
| POST | `/v1/workspaces/{workspaceId}/llm-providers` | workspace | workspace | Add an llm provider connection |
| DELETE | `/v1/workspaces/{workspaceId}/llm-providers/{connectionId}` | workspace | workspace | Remove an llm provider connection |
| GET | `/v1/workspaces/{workspaceId}/llm-providers/{connectionId}` | workspace | workspace | Read an llm provider connection |
| PUT | `/v1/workspaces/{workspaceId}/llm-providers/{connectionId}` | workspace | workspace | Replace an llm provider connection |
| DELETE | `/v1/workspaces/{workspaceId}/llm-usage/budget` | workspace | workspace | Remove the monthly AI spending limit |
| GET | `/v1/workspaces/{workspaceId}/llm-usage/budget` | workspace | workspace | Read the monthly AI spending limit |
| PUT | `/v1/workspaces/{workspaceId}/llm-usage/budget` | workspace | workspace | Set the monthly AI spending limit |
| GET | `/v1/workspaces/{workspaceId}/llm-usage/prices` | workspace | workspace | Read the model prices |
| PUT | `/v1/workspaces/{workspaceId}/llm-usage/prices` | workspace | workspace | Replace the workspace price list |
| GET | `/v1/workspaces/{workspaceId}/llm-usage/summary` | workspace | workspace | Summarize AI usage and cost |
| POST | `/v1/workspaces/{workspaceId}/managed-resources` | workspace | managed_resource | Submit a canonical managed resource write request |
| GET | `/v1/workspaces/{workspaceId}/managed-resources/{resourceId}` | workspace | managed_resource | Fetch one canonical managed resource entity |
| POST | `/v1/workspaces/{workspaceId}/memberships` | workspace | workspace_membership | Submit a workspace membership write request |
| GET | `/v1/workspaces/{workspaceId}/memberships/{workspaceMembershipId}` | workspace | workspace_membership | Fetch one workspace membership record |
| GET | `/v1/workspaces/{workspaceId}/permission-recalculations/{permissionRecalculationId}` | workspace | workspace | Fetch one workspace-scoped effective-permission recalculation record. |
| POST | `/v1/workspaces/{workspaceId}/quota-decisions` | workspace | workspace | Decide a product quota against tenant plan limits and caller-reported usage |
| GET | `/v1/workspaces/{workspaceId}/realtime` | workspace | workspaces | Read workspace realtime configuration |
| GET | `/v1/workspaces/{workspaceId}/service-accounts` | workspace | service_account | List service accounts for one workspace |
| POST | `/v1/workspaces/{workspaceId}/service-accounts` | workspace | service_account | Submit a canonical service account write request |
| DELETE | `/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}` | workspace | service_account | Delete a service account and its Keycloak client |
| GET | `/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}` | workspace | service_account | Fetch one canonical service account entity |
| POST | `/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}/credential-issuance` | workspace | service_account | Reveal the current client secret for one workspace service account. |
| POST | `/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}/credential-revocations` | workspace | service_account | Revoke one or all active credential references for a workspace service account. |
| POST | `/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}/credential-rotations` | workspace | service_account | Rotate the active credential reference for one workspace service account. |
| GET | `/v1/workspaces/{workspaceId}/workflow-jobs/{jobRef}` | workspace | workflow_job | Get one workspace-scoped workflow job status. |

## Realtime

Workspace-scoped document collection and PostgreSQL table change streams over Server-Sent Events.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/realtime/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/changes` | workspace | change_stream | Stream document collection changes |
| GET | `/v1/realtime/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/changes` | workspace | change_stream | Stream PostgreSQL table changes |

## Plans

Plans console control-plane operations.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/plans` | platform | plans | List the plan catalogue |
| POST | `/v1/plans` | platform | plans | Create a draft plan |
| DELETE | `/v1/plans/{planId}` | platform | plans | Delete a never-assigned inactive plan |
| PUT | `/v1/plans/{planId}` | platform | plans | Update plan details and entitlements |
| POST | `/v1/plans/{planId}/lifecycle` | platform | plans | Transition plan lifecycle status |

## Quota dimensions

Quota dimensions console control-plane operations.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/quota-dimensions` | platform | quota_dimensions | List quota dimension definitions |

## Tenant plan

Tenant plan console control-plane operations.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/tenant/plan` | tenant | tenant_plan | Read the caller tenant current plan |

## Console

Console control-plane discovery.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| GET | `/v1/console/session` | platform | console | Read the verified console session |

## Async operation query

Async operation query control-plane discovery.

| Method | Path | Scope | Resource | Summary |
| --- | --- | --- | --- | --- |
| POST | `/v1/async-operation-query` | tenant | async_operation_query | Query asynchronous operations, logs or results |
