# Serverless audit event contract v1

The published v1 contract is immutable. Audit records form an append-only stream:
never update or replace an existing record. Each record has a UUID `event_id`,
used as its stable identity, and `schema_version` equal to `"1"`.

The normative contract is [the JSON Schema](v1/audit-event.schema.json), using
JSON Schema 2020-12 with format assertion enabled. The fixtures and
`audit-events.contract.test.mjs` pin the event inventory and exact payload keys.
Run `pnpm test:contracts` and `pnpm lint` from the repository root.

Every event requires `event_id`, `schema_version`, `event_type`, `occurred_at`,
`actor`, `scope`, `outcome`, `before` and `after`. Actors identify a user,
superadmin, service or system. Outcomes are `allowed`, `denied` or `failed`.
Tenant scopes require only `tenant_id`; workspace scopes require both
`tenant_id` and `workspace_id`. Platform scopes forbid both identifiers and
are reserved for catalog events.

## Allowed payloads

| Event | Before | After |
| --- | --- | --- |
| `oci_authorization.mode_changed` | null or mode, workspace_ids | mode, workspace_ids, acknowledged_risk_version |
| `oci_authorization.revoked` | mode, workspace_ids | grace_window_seconds, acknowledged_risk_version |
| `oci_authorization.byo_flag_changed` | workspace_id, byo_enabled | workspace_id, byo_enabled, acknowledged_risk_version |
| `catalog.entry_created` | null | entry_ref, kind, digest, status (draft) |
| `catalog.entry_status_changed` | entry_ref, status | entry_ref, status; optional window_end, replacement, block_invocations |
| `catalog.visibility_changed` | entry_ref, visibility, allowlist | entry_ref, visibility, allowlist |
| `catalog.default_alias_changed` | null or mode, language, entry_ref | mode, language, entry_ref |
| `security.shim_delivery_refused` | null | revision_id, reason |
| `host_call.denied` | null | capability, reason |
| `egress.denied` | null | destination_host, destination_port, reason |
| `credential.verification_failed` | null | reason |
| `credential.renewal_failed` | null | reason |
| `network_isolation.qualification_recorded` | null | result, evidence_ref |
| `secret_grant.used` | null | grant_id, binding_name |
| `workflow.started` | null | workflow_id |
| `workflow.signaled` | null | workflow_id, signal_name |

OCI modes are `none`, `all_projects` and `selected_projects`. Only selected
projects have a nonempty UUID workspace list. Every OCI mutation records the
acknowledged risk version; revocation grace is an integer from 0 to 86400 seconds.
Catalog statuses are draft, enabled, deprecated, retired and disabled. A deprecated
result requires a date-time `window_end` and replacement entry reference.
`block_invocations` is permitted only for disabled results. Global visibility has
an empty allowlist; allowlist visibility requires entries with a tenant UUID and
optional workspace UUID. Default aliases use mode wasm or oci and a language ident.

## Secret exclusion and shared types

All objects reject additional properties. Before and after carry only the fields
listed above, never configuration snapshots or secret values. Do not put secret
values into any permitted field either; content-based secret detection is outside
this contract. Reasons and identifiers are machine codes matching
`^[a-z][a-z0-9_.:-]{0,63}$`, never free text. The shim refusal reason is specifically
`shim_identity_unverified` or `shim_port_conflict`.

UUIDs and timestamps use `uuid` and `date-time` formats. Destination hosts use
`hostname`, and ports range from 1 to 65535. Entry references match
`^[a-z0-9][a-z0-9._-]*@[A-Za-z0-9._-]+$`; digests and qualification evidence
references match `^sha256:[a-f0-9]{64}$`. Qualification results are passed or failed.

Valid fixtures cover every event and optional property. Invalid fixtures name the
failing JSON Pointer in `path`; format cases also pin the `format` error keyword.
This contract defines no emitter, storage, query, retention or credential delivery
implementation.
