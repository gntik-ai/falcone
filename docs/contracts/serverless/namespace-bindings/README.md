# ctr-namespace-bindings v1

The operator-owned configuration has `schema_version: 1` and a `tenants`
array. Each entry binds a verified `tenant_id` to `pools` entries containing a
language `profile` and preprovisioned worker-pool `namespace`. An optional
`oci_namespace` binds that tenant's preprovisioned OCI execution namespace.
No field is tenant-settable. The JSON schema defines the structural contract;
semantic validation additionally rejects duplicate tenants, duplicate profiles
within a tenant, and any namespace claimed by different tenants (across both
pool and OCI fields). Sharing between profiles of the same tenant is permitted.
Non-additive changes require a new major version.

## Resolution and ownership

`apps/control-plane/namespace-resolver.mjs` accepts an operator-supplied object,
so chart configuration can supply it without a chart dependency. The runtime
configuration owner must load and validate the whole set before enabling work;
an invalid replacement must never be partially applied. Runtime persistence and
chart rendering are deferred to their respective tasks. An omitted configuration
is an empty binding set and refuses all work.

Call `resolve(identity, revision)` only with the verified identity's `tenantId`
and trusted revision metadata's `profile` and `runtime_mode` (default `wasm`).
The caller must authenticate using the SEC-01 identity boundary before calling.
Pool lookup must succeed in both modes. Wasm returns the pool namespace; OCI
returns the tenant's `oci_namespace` and refuses execution if it is absent.
This field grants placement only, not OCI execution authorization.

Unknown tenants, profiles, unsupported modes and absent OCI bindings all produce
`NAMESPACE_BINDING_UNAVAILABLE` (403) with the same tenant-safe message, without
revealing other tenants or configuration. There is no default namespace.
Request, manifest, guest and invocation parameter namespace fields are ignored.
Labels never authorize placement. Resolution performs no Kubernetes reads or
writes and never creates namespaces; administrators preprovision all namespaces.
Only an explicit operator mapping can return a namespace, including a platform
or system namespace; caller input cannot select one.

## Admission and dispatch integration

`apps/control-plane/serverless-admission-dispatch.mjs` provides admission and
dispatch entry points that resolve before invoking any projection, dispatch
record or execution writer. Each call resolves again against private immutable
configuration. Trusted callbacks must use the resolved top-level `namespace`,
never fields inside the revision or invocation parameters.
The existing Knative function executor is a separate legacy execution path;
this module establishes the serverless integration boundary without introducing
the desired-state projection or pool reconciler deferred to DEP-02 and DEP-03.

## Conformance

`fixtures/v1/cases.json` includes the operator binding set and versioned requests
with expected namespaces or safe errors. Collision fixtures fail semantic
validation even though their JSON shape is valid. `pnpm test:contracts` checks
both schema validation and resolver behavior.
