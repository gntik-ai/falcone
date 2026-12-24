# Console tenant/workspace context consistency

The web console keeps the active context in `ConsoleContextProvider`
(`legacy source at 69296937330b61be2bbf2c7267520196499fc038:src/lib/console-context.tsx`). The active tenant drives the workspace list loaded
from `GET /v1/workspaces?filter[tenantId]=...`, and the active workspace is selected from that list.

## Tenant selection events

Selecting a different tenant clears the previous active workspace, clears the previous workspace
list, and lets the existing workspace loader fetch workspaces for the new tenant. This prevents a
workspace from one tenant from remaining active under another tenant.

Selecting the tenant that is already active is idempotent when workspace state is healthy: the
console preserves the current workspace list and active workspace instead of clearing them. If the
active tenant already has an empty or errored workspace list, the same-tenant event increments the
workspace reload key so the existing loader issues another `GET /v1/workspaces`.

## Empty workspace recovery

The shell offers `Reintentar workspaces` not only when a workspace request returns an explicit error,
but also when an active tenant has an empty, non-loading workspace list. This gives operators a
manual recovery path if frontend state is ever cleared without a backend error. A genuinely empty
tenant still renders the empty workspace option, but the retry path remains available and harmless.

## Scope

This behavior is frontend-only. It uses the existing workspace list endpoint and reload path; it does
not change OpenAPI or AsyncAPI schemas, generated clients, response shapes, status codes, auth
claims, backend routes, route catalog artifacts, or realtime event payloads.

## Next console sign-in and tab isolation

In `apps/web-console-next`, `/login` accepts an optional Organization slug or id.
The browser remembers the last submitted organization; explicit `tenantId` or
`tenant` query parameters take precedence. An empty field uses the platform realm.
Expired tenant sessions and sign-out preserve the organization in the login URL.
Unknown organizations, unknown accounts and incorrect passwords return the same
public credentials error. Credential feedback suggests checking the organization
and does not expose identity-provider diagnostic text.

Every non-platform role loads its organizations by the principal's `tenantIds`,
including tenant developers, viewers and workspace roles. It never requests the
platform tenant collection. Workspace choices come from the existing server list
and are restricted by workspace ids in the session when present. Server read and
deployment permissions are unchanged.

The active context snapshot uses `sessionStorage` for each tab. The existing
`localStorage` key supplies a default only when that tab has no snapshot, and each
snapshot remains bound to its user id. A second tab's workspace or account cannot
replace the first tab's selection on reload. Route workspace ids retain their
existing precedence over stored selections.

This change resolves #2239, #2242 and #2254 through issue #2282. Staging verification
still requires tenant-admin and tenant-developer sign-in, session expiration and
two-tab reload checks. Login parity screenshots require independent checker
assessment and operator approval before deployment.
