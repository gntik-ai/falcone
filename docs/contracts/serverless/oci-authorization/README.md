# ctr-oci-authorization v1

Falcone owns this tenant-scoped PostgreSQL state. The Falcone-owned migration
`apps/control-plane/migrations/001-oci-authorization.sql` runs during tenant schema
startup. This builds toward Proposed ADR 0009 without claiming its acceptance.
Missing rows mean `none`; no existing tenant is enabled by rollout.

The normative payload is `oci-authorization.v1.schema.json`. The fixture in
`fixtures/disabled-tenant.json` represents the rollout default.

- `mode`: `none` authorizes no workspace; `all` authorizes every current and future
  workspace of the tenant; `selected` authorizes only the listed workspaces.
- `workspaces`: unique persisted workspace IDs belonging to the target tenant.
  In `all`, entries configure BYO exceptions; unlisted workspaces have BYO disabled.
  In `none`, the list must be empty. In `selected`, it must be nonempty.
- `byoEnabled`: whether this workspace may use BYO images. Enabling BYO requires
  at least one registered signing key. Keys have unique `keyId` values per
  workspace and a public SPKI PEM in `publicKeyPem`. Private keys are never accepted.
  Workspace keys are registered by replacing this setting; tenant admins cannot
  register keys. Keys confer no authority outside their workspace.
- `acknowledgedRiskVersion`: the exact platform residual-risk version acknowledged
  by the superadmin. Non-`none` writes require a nonempty current platform version
  and an exact match. `none` always remains available as the kill switch.
- `revocationGraceSeconds`: required, default 0, provisional maximum 86400 (24 h).
  This task stores the window; admission enforcement and revocation drain follow
  in OCI-01.t3 and OCI-01.t4.

## Access and isolation

`GET` and `PUT /v1/tenants/{tenantId}/oci-authorization` expose raw settings only
to verified platform superadmins (including the existing `platform_admin` mapping).
Internal platform operators are denied. PUT replaces the complete setting, validates
workspace ownership from PostgreSQL, and serializes with platform risk-version changes.
Invalid payloads return 400, missing tenants on write return 404, and missing or
mismatched risk acknowledgement returns 409. Unknown tenant reads return the safe
`none` default. Anonymous HTTP requests return 401; unauthorized roles return 403.

`GET /v1/tenant/serverless/oci-authorization` gives verified tenant owners/admins
without a workspace binding a read-only effective projection for their JWT tenant.
Other roles cannot read it. Caller-supplied tenant overrides are rejected.
The projection contains version, mode, grace seconds, and workspace ID/BYO flags;
it omits signing keys and the raw acknowledged version. An empty or changed
platform version makes the projection `none` until acknowledged again.
There is no tenant-facing write operation. The existing dispatch audit mechanism
records `tenant.oci-authorization.update` as an access control modification; the
specialized OCI audit event contract remains OCI-01.t2 work.

`oci_platform_settings.current_risk_version` starts empty. No HTTP endpoint in this
change can modify it. OCI-01.t6 will bind it to the published register; this task
neither reads that register nor supplies an initial version. All OCI enablement
therefore fails closed before that binding and OCI-07 evidence.
