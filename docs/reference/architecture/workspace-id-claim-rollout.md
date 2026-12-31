# Workspace identity claim — rollout and back-fill runbook

Operator runbook for the #961 fix (`fix(iam): mint the workspace_id claim in tenant realms`).

Tenant realms were provisioned without the Keycloak 26 user-profile declarations for `tenant_id` /
`workspace_id`, and with `tenant-context` / `workspace-context` client scopes that carried no
protocol mappers. Keycloak therefore discarded the attributes the platform stamped, and no principal
in a tenant realm ever received a `workspace_id` claim.

The code fix repairs **provisioning**. It does not repair anything that already exists, so a deploy
alone changes nothing observable. Read the whole of §1 before starting.

## 1. What "deployed" means here — three steps, not one

| Step | Reaches | Without it |
| --- | --- | --- |
| Publish + roll the `in-falcone-control-plane` image | Realms provisioned **after** the roll | Every new tenant keeps the defect |
| Run the back-fill | Realm **configuration** of existing realms | Existing realms stay claim-less forever |
| Re-stamp existing users | Attribute **values** on existing principals | Existing users keep `workspace_id: null` even in a repaired realm |

The third step is the one most easily missed. Declaring an attribute cannot invent a value that
Keycloak discarded at create time — this was confirmed against a real Keycloak 26: a retrofitted
realm mints the claim for a *newly created* principal while the pre-existing user still returns
`null`. The back-fill reports that population as `usersWithoutStoredWorkspaceId`.

## 2. Pre-flight — read the state before changing it

This deployment has known drift. Confirm all four before an announced window is agreed.

```bash
kubectl config current-context                 # MUST be the expected default context
echo "$FALCONE_NS"                             # MUST be the Falcone namespace, and only that

# (a) Does the running pod match what the chart pins? At the time of writing it did NOT:
#     running sha256:0c6aeff8...  vs  Helm-pinned sha256:27aedb...
kubectl -n "$FALCONE_NS" get deploy falcone-control-plane \
  -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
helm get values falcone -n "$FALCONE_NS" | grep -A3 'in-falcone-control-plane'

# (b) Do the last upgrades tell a happy story? At the time of writing revisions 17 and 18 FAILED
#     on pre-upgrade hooks (eso-preflight, then falcone-temporal-schema).
helm history falcone -n "$FALCONE_NS"

# (c) How far behind is the deployment? Staging ran 0.3.1 against a v0.6.4 release line.
helm list -n "$FALCONE_NS"
```

**A `helm upgrade` reverts any out-of-band `kubectl patch` or `kubectl set image` another track is
relying on.** If (a) shows drift, find its owner before upgrading — the drift is someone's working
state, not noise. Two Deployments (`falcone-control-plane-executor`, `falcone-workflow-worker`) are
also known to carry a hand-set `runAsUser: 1000` masking #965.

## 3. Publish the image

Images are built by `.github/workflows/release-images.yml`, which runs on a published GitHub Release
or on `workflow_dispatch` with an explicit version. Use the workflow — do not build and push by hand
from a workstation. Hand-built images are how this deployment stopped being reproducible from the
charts repo.

```bash
gh workflow run release-images.yml -f tag=<VERSION>      # e.g. 0.3.2
gh run watch "$(gh run list --workflow=release-images.yml --limit 1 --json databaseId \
  --jq '.[0].databaseId')"
```

Only `in-falcone-control-plane` carries this fix. The other images in the matrix are unchanged by it.

## 4. Roll the control plane

The chart lives in `falcone-charts`; this repo does not edit it. Pin the new version through the
release values that already exist, in an announced window.

```bash
helm upgrade falcone <chart> -n "$FALCONE_NS" --reuse-values \
  --set controlPlane.image.tag=<VERSION> --set controlPlane.image.digest=<DIGEST> \
  --atomic --timeout 10m
```

`--atomic` matters here specifically because of §2(b): the pre-upgrade hooks on this release have
failed twice, and without it a hook failure leaves the release wedged rather than rolled back.

Verify the roll before continuing:

```bash
kubectl -n "$FALCONE_NS" rollout status deploy/falcone-control-plane --timeout=5m
kubectl -n "$FALCONE_NS" get deploy falcone-control-plane \
  -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
```

### Confirm the fix is live before touching existing realms

Provision one throwaway tenant, then decode a token for a principal in it. The claim must be
present. Purge the tenant afterwards.

```text
POST /v1/tenants                       -> 201
POST /v1/auth/signups {tenantId, workspaceId}
ROPC against the tenant realm          -> access token
decode payload                         -> workspace_id == the provisioned workspace
```

If the claim is absent here, stop. The back-fill cannot help, because provisioning itself is still
wrong.

## 5. Back-fill existing realms

`scripts/backfill-tenant-realm-identity-claims.mjs` re-applies the two idempotent helpers
(`relaxUserProfile`, `applyRequiredClientScopes`) to every active tenant realm. It is **dry-run by
default**; `--apply` writes.

This mutates Keycloak realm configuration for every tenant, so it belongs in an announced window
(CLAUDE.md rule 4) and is human-review gated (rule 7).

```bash
export KEYCLOAK_BASE_URL=... KEYCLOAK_ADMIN_USERNAME=... KEYCLOAK_ADMIN_PASSWORD=...
export PROVISIONING_DB_URL=...

node scripts/backfill-tenant-realm-identity-claims.mjs            # dry run — reads only
node scripts/backfill-tenant-realm-identity-claims.mjs --apply
```

Handle the admin credentials as credentials: prefer an in-cluster job or a shell that does not
persist history, never write them to a file in a scratch directory, and shred anything that does end
up on disk. This campaign has already had one incident of tokens left behind by agents that died
mid-run.

Read the dry-run report first. Per realm it prints `missingAttributes` and `missingMappers`; a realm
listing neither needs no work. The run is safe to repeat — the profile PUT is skipped when nothing
changed, and the mapper POST is skipped when a mapper of that name is present, so a second `--apply`
is a clean no-op.

## 6. Re-stamp existing principals

The back-fill's `usersWithoutStoredWorkspaceId` is the remaining work: principals created while the
attributes were undeclared, or through the admin route before #1016, hold no stored `workspace_id`,
and no realm-level change can supply one. Fix #961 repaired realm declarations and signup; #1016
also makes `POST /v1/tenants/{tenantId}/users` stamp `tenant_id` from the resolved tenant and, when
`workspaceId` is supplied, a validated canonical `workspace_id`. Older principals still need the
manual procedure below.

The admin route accepts a workspace id or slug within the tenant. Without `workspaceId`, it stamps
only `tenant_id` and deliberately creates a tenant-level principal. Its 201 response makes this
explicit with `workspaceId: null` and `principalScope: 'tenant'`; a bound principal instead returns
the canonical `workspaceId` and `principalScope: 'workspace'`. Console-created users remain
tenant-level until the console adds a workspace picker.

### Choose the scope for a new tenant user

When calling `POST /v1/tenants/{tenantId}/users`, explicitly choose whether the new user needs a
workspace binding. The caller must be a superadmin or an owner/admin of the resolved tenant.

To create a **tenant-level user without a workspace binding**, deliberately omit the `workspaceId`
property from the request body:

```json
{
  "username": "tenant-member",
  "roles": ["tenant_developer"]
}
```

This creates the user in the tenant realm with only the canonical `tenant_id` attribute. The 201
response includes `"workspaceId": null` and `"principalScope": "tenant"`. No default workspace is
selected. This is a supported scope choice; it does not grant a workspace binding, and access still
depends on the assigned roles and the endpoint's authorization rules.

To create a **workspace-bound user**, supply the intended workspace's id or slug in the same request:

```json
{
  "username": "workspace-member",
  "roles": ["tenant_developer"],
  "workspaceId": "default"
}
```

The route resolves that workspace within the tenant, stores its canonical id as `workspace_id`, and
returns the canonical `workspaceId` with `"principalScope": "workspace"`. An unknown workspace or
one belonging to another tenant returns 400 `WORKSPACE_NOT_IN_TENANT` before user creation.

Omission is the way to request tenant scope: sending `workspaceId: null`, an empty string, whitespace
or a non-string value returns 400 `VALIDATION_ERROR`. Caller-supplied `attributes` cannot select or
override either binding. These choices apply to this admin creation route; signup continues to
stamp a validated workspace binding.

### Repair users intended to have a workspace binding

Each such user needs its binding written through the admin path, which requires deciding **which** workspace
each principal belongs to — the platform did not record it anywhere else, so this is not mechanical.
Options, in order of preference:

1. Derive the binding from an authoritative source (an invitation record, a workspace membership
   list, the tenant's own provisioning request) and write it per user.
2. Re-create the principal through signup or the admin route with an explicit `workspaceId`; both
   now stamp a validated binding.
3. Leave tenant-level principals alone: they legitimately have no `workspace_id`, and the absence is
   correct rather than a gap to fill.

Do not bulk-assign a default workspace. `workspace_id` is what workspace-scoped authorization binds
to, so a guessed binding is a granted authorization.

### Existing workspace service accounts (#1165)

Run the following by hand inside the control-plane pod, in an announced operator window with
concurrent IAM edits, SA issuance, rotation and revocation paused. These commands use the pod's
existing Keycloak and provisioning DB environment; never print credentials or tokens. R3 human
approval and both-provider review are required before the operator window.

```bash
cd /repo
node scripts/backfill-workspace-service-accounts.mjs
node scripts/backfill-workspace-service-accounts.mjs --apply
```

Review the dry-run's per-SA `plan`, `previousRoles`, `extraRoles` and `failed` entries first.
Workspace IDs come exclusively from the registry join, not attributes or groups. The complete
preflight is read-only. Revoked rows are reported with a nonzero status and left untouched,
including their registered clients; they do not block active SAs. Orphan/mismatched active rows,
unregistered service-account clients or conflicting mappers prevent all forward writes. Resolve
discrepancies through the existing lifecycle/admin procedures; never reactivate a revoked row.
Effective extra roles (including group/composite grants) are reported for review and never removed.

Apply locks and rechecks each registry row, verifies the client UUID, clientId and kind in its
tenant's realm, and disables the client during migration. It installs and verifies the hardcoded
W mapper before detaching canonical `workspace-context` from default/optional scopes, verifies
that no other workspace claim sources remain, assigns `workspace_service_account` last, then
verifies effective roles before restoring the client's enabled state. A second successful apply
makes zero writes. No token or client secret is fetched or logged.

Legacy SAs normally have no stored workspace attribute. Blank, missing, multiple, foreign and
group-inherited attribute values cannot authorize a grant or supply W. The script does not read
them as workspace authority or rewrite them: it disables issuance before installing W and removes
the canonical attribute scope before verifying claim sources and assigning the role. Failure to
prove the hardcoded W is the only remaining workspace source keeps the client disabled with no
new role. Failed migrations keep bindings intact; roles that predate the run are kept. An
unmarked client already disabled before a run stays disabled. A failed migration of a previously
enabled client records `in-falcone.workspace-rollback=W` while keeping it disabled. Resolve the
reported failure, review the dry-run's `enable-marked-client` plan, then rerun the forward script;
it finishes the binding and role checks before restoring issuance. Do not run fleet-wide rollback
just to recover a failed forward migration, or manually enable a partial SA.

### One explicitly selected end-user

Use canonical tenant, user and workspace IDs, with one user and one workspace per invocation:

```bash
cd /repo
node scripts/rebind-workspace-user.mjs --tenant TENANT_ID --user USER_ID --workspace WORKSPACE_ID
node scripts/rebind-workspace-user.mjs --tenant TENANT_ID --user USER_ID --workspace WORKSPACE_ID --apply
```

This is dry-run by default. It checks workspace ownership and excludes SA users, treats blank
values as absent, refuses a different existing binding, and preserves the full normalized user
attribute map on PUT. It re-reads the user and requires exactly `workspace_id=[W]` before reporting
success; a realm that discards undeclared profile attributes returns exit 9 with
`workspace-binding-not-persisted`. Repair the realm's profile declaration before retrying.
An identical binding is a no-op. The user needs a **new token** afterwards.
No group membership or token input supplies the workspace ID.

| Exit code | Meaning |
| --- | --- |
| 0 | Successful plan, binding or unchanged binding |
| 2 | Invalid, duplicate or bulk arguments |
| 3 | Unknown workspace |
| 4 | Foreign-tenant workspace |
| 5 | Unknown user |
| 6 | Service-account user |
| 7 | User already bound to another workspace |
| 8 | Unknown tenant / missing tenant realm |
| 9 | DB or identity-provider operation failed (safe message only) |

## 7. Verify

```text
GET  {kc}/admin/realms/{realm}/users/profile
  -> declaredAttributes includes tenant_id and workspace_id
  -> both carry permissions.edit == ["admin"]        (never "user")

GET  {kc}/admin/realms/{realm}/client-scopes
  -> workspace-context has a workspace_id oidc-usermodel-attribute-mapper
  -> tenant-context has NO usermodel mapper           (deliberate — see below)

ROPC against the tenant realm, decode the access token
  -> workspace_id present for a workspace-bound principal
  -> tenant_id still equals the realm name
```

`tenant-context` carrying no user-attribute mapper is intentional and must stay that way. A tenant
realm's name *is* the tenant id, and `createTenant` stamps it with a hardcoded, un-forgeable client
mapper. A second user-attribute-sourced mapper for the same claim would make the emitted value
undefined. `bbx-wsid-04` fails if one is ever added.

## 8. Rollback

### Workspace service-account repair (#1165)

Use the separate rollback script before reverting the image. It is dry-run by default and inspects
each SA before writing. Run it in the same announced operator window. Set the script process's
`SA_REVOCATION_SKEW_SEC` to the **maximum configured skew across control-plane and executor**;
the executor may use a larger value than the pod's default.

```bash
cd /repo
node scripts/rollback-workspace-service-accounts.mjs
node scripts/rollback-workspace-service-accounts.mjs --apply
```

Rollback acts on each safely verified active SA independently; rejected or revoked rows are
reported with nonzero status and left untouched without blocking the others. It includes SAs
created natively by #1140 as well as back-filled SAs. It requires the canonical hardcoded W binding;
a canonical `workspace-context` left attached by a partial migration is retained while disabled.
Clients without W or with conflicting sources are reported and left untouched. It disables the
client while preserving client attributes and stamps `in-falcone.workspace-rollback=W` only if
the client was enabled at inspection. An already disabled client keeps its existing marker state:
rollback must not make an incident/lifecycle-disabled client eligible for re-enabling. It sets
`credentials_invalidated_at` to at least the current **database clock** plus `SA_REVOCATION_SKEW_SEC + 2`
seconds, removes only the `workspace_service_account` role, and keeps the binding and all other
roles. Inherited workspace roles that cannot be removed are reported; the client remains disabled.
Removing only the role from an enabled SA or removing W would widen access and is prohibited.

The cutoff commits with the per-SA registry-lock transaction. If a later Keycloak step or the
commit fails, that cutoff may be rolled back even though the client remains disabled/marked and
its role may have been removed. Treat a nonzero rollback report as incomplete: old tokens may
remain valid until expiry. Resolve the failure and rerun rollback until it succeeds before
reverting the image or claiming that old tokens have been invalidated.

Wait at least `SA_REVOCATION_CACHE_MS` (default **10 seconds**) after successful rollback before
checking that previously issued tokens are rejected by both control-plane and executor. The
revocation comparison remains `iat < floor(cutoff) - skew`: the preceding second is rejected;
the equality boundary is accepted. The future cutoff puts both boundaries after pre-rollback
issuance. No new token should be issued while the client is disabled. Do not include tokens in
logs or the report. These live checks are operator verification, not repository delivery gates.

Later rotate/revoke calls use `GREATEST` and cannot lower a future watermark. To restore a marked
client, review and rerun the forward back-fill, which verifies the binding and roles before
re-enabling it. The active marker is overwritten with the nonempty value `restored:W` and verified
while disabled, avoiding Keycloak-version differences in null attribute deletion. Only a marker
equal to W permits recovery; `restored:W` records completion and never permits re-enabling a
subsequently disabled client. A failed forward recovery restores the active W marker so the next
dry run reports the remaining recovery work. A second successful forward apply makes zero writes.
Existing unmarked disabled clients remain disabled, including across rollback and forward reruns.
Wait until the reported cutoff has passed before expecting new tokens to be accepted.
The monotonic SQL can remain in place across an image rollback.

### Earlier realm/profile rollout

| Step | Reverse |
| --- | --- |
| Image roll | `helm rollback falcone <previous-revision> -n "$FALCONE_NS"` |
| Back-fill | Not automatically reversible, and normally should not be reversed |
| User re-stamp | Keep the verified binding; removing it can widen access. Disable the user if access must stop. |

The back-fill is additive: it declares two attributes and adds one protocol mapper. Reverting it
would re-break claim minting rather than restore a good state. If a rollback of the *image* is
needed, the back-filled realm configuration is harmless to leave in place — the pre-fix code neither
reads nor removes it.

## 9. What this rollout does not fix

- **Fail-open workspace checks.** The executor's path↔credential binding check, the gateway's
  `WORKSPACE_SCOPE_MISMATCH` denial and the console's workspace filter are all skipped when the claim
  is absent. A workspace-bound principal now carries it, so those checks bind for that population —
  but a tenant-level principal legitimately has no claim, so closing them properly requires workspace
  *membership*. That is #973, and this rollout does not discharge it.
- **The unscoped `getWorkspace`.** Signup and the admin user route use `getWorkspaceInTenant`; the
  unscoped lookup and its other callers still resolve `id = $1 OR slug = $1` with no tenant predicate
  and no ordering.
- **Workspace `status`.** Neither lookup consults it, so an archived workspace still yields a binding.

## Existing member workspace access (#2319)

Organization owners and administrators can give an existing user one workspace role
from Members. PUT `/v1/tenants/{tenantId}/users/{userId}/workspace-access` accepts
`workspaceId` and one of `workspace_viewer`, `workspace_developer`, or
`workspace_admin`. DELETE removes this binding and these roles. Other attributes
and roles remain intact. Remove an existing binding before selecting a different
workspace; otherwise the API returns `409 USER_BOUND_TO_OTHER_WORKSPACE`.
Removal also clears bindings to workspaces that have been deleted.
The change applies at the next session refresh, which may take a few minutes. IAM or audit failures
restore the previous attributes and workspace roles and return an error.

Tenant owners and administrators retain organization scope even with a workspace
binding. The narrowing filters corrected in this change are:

- `deploy/gateway-config/plugins/scope-enforcement.lua`: the access-phase workspace
  scope gate reads verified realm roles and exempts human tenant owners and administrators.
  Service accounts remain workspace-bound; tenant ownership is checked upstream.
- `apps/control-plane-executor/src/runtime/server.mjs`: credential and hosted MCP workspace
  gates exempt tenant user administrators, retain tenant ownership checks, and use the path workspace
  for executor identity. API keys and service accounts retain their credential scope.
- `apps/control-plane-executor/src/iam-tenant-roles.mjs`: tenant administrators retain access
  to all tenant custom roles and create tenant-wide roles despite a workspace binding.
- `apps/web-console-next/src/shell/context.tsx`: workspace selection inventory.
- `packages/workspace-docs-service/actions/workspace-docs.mjs`: human tenant owners and
  administrators can read another workspace's docs after a database tenant-ownership check.
  Note POST/PUT/DELETE retain the credential workspace binding and require workspace admin
  or owner; service accounts and workspace-only users remain bound for reads too.
  `apps/control-plane/route-invoke.mjs` forwards verified service-account identity to the action.
- `apps/control-plane/route-invoke.mjs`: workspace workflow status authorization.
- `apps/control-plane/oci-authorization.mjs`: effective tenant OCI settings view.
- `packages/provisioning-orchestrator/src/actions/workspace-capability-catalog.mjs`:
  capability catalog authorization, still checked against persisted tenant ownership.

The Function mutation predicate still requires a write-capable workspace role and
a binding to the target workspace.
