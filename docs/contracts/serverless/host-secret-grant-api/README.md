# Host secret grant API v1

`ctr-host-secret-grant-api` defines resolve authorization for the trusted Wasm host
binding and trusted OCI shim. This is documentation and a test-only evaluator,
with no dispatcher, shim or WIT implementation of its own.

## Runtime binding

For Wasm Functions the control plane binds this contract at run time in
[`function-secret-grant.mjs`](../../../../apps/control-plane/function-secret-grant.mjs),
on an internal listener; see
[Workspace secrets](../../../reference/architecture/functions-native-alpha.md#workspace-secrets).
There `credential` is the signed per-attempt execution credential, which the route
verifies before using any claim.

## Resolve boundary

The request contains exactly `credential` and `secret_ref`. `credential` represents
the claims obtained by verifying the per-attempt execution credential, not an
unsigned guest assertion. Signing, credential encoding and replay protection belong
to [ctr-execution-credential](../execution-credential/README.md).
The test model calls that contract's reference verifier with trusted holder and
admission context. A production adapter must authenticate before using these claims.

Scope comes exclusively from verified credential claims. The request has no tenant,
workspace, scope, delivery, env, file or image fields. Unknown fields reject.
Trusted context must never be supplied by a guest.

Authorization requires an active attempt, current credential, matching tenant,
workspace, pool/profile, revision, activation and attempt, an authorized holder and
an active handle bound to that attempt. All upstream verification failures deny.
The requested capability must match both the pinned attempt grants and the allowed
credential capabilities, using [ctr-capability-grants v1](../capability-grants/README.md).
Its `secretRef.name` must equal the requested reference. Optional `secretRef.version`
pins a version. No grant, no matching reference or no scoped material means deny.
A reference ID from another tenant or workspace never changes lookup scope.

Every denial, including missing references and verification failures, has exactly
these UTF-8 bytes, without additional fields or a trailing newline:

```json
{"verdict":"deny","error":"secret-access-denied"}
```

Implementations must not expose upstream reason codes, existence, backend errors
or values in error details. This response does not promise timing equivalence.
Malformed requests fail schema validation; if surfaced through resolve they use
the same denial.

## Delivery and rotation

Material comes only from the existing OpenBao/External Secrets path. This contract
specifies no OpenBao authentication method, policy or operator configuration.
Values are fetched for each attempt, used only inside its authorized host operation
or narrow binding, and never cached beyond that attempt. Rotation reaches the next
attempt of consumers whose grants name the reference; it does not broaden grants.
Version-pinned grants do not silently move to another version.

Only trusted holders receive credentials or backend material. The OCI container
receives exactly `{ "handle": "<opaque-per-attempt-handle>" }`, never a credential
or material. The shim uses its trusted registry to resolve this handle. No env,
file or image delivery exists. Guest exposure is never implied by this contract;
reviewed exposure and the narrow guest binding remain separate concerns.

The trusted-holder success response contains `value` and `version`. The evaluator
substitutes an obvious synthetic sentinel for backend bytes; it models selection
without storing material. `container_response` is null for Wasm and a handle-only
object for OCI. Only that nested response may cross into the container.
Fixtures contain synthetic claims and version metadata, no operational credentials
or secret values. The test resolver has no backend and never returns real material.

Manifest, telemetry, audit and build-output records use the closed `record` schema:
only `kind` and `reference_ids` are allowed. Values must never enter manifests,
artifacts, logs, telemetry, audit records or build outputs.

## Conformance and rollout

`v1.schema.json` defines closed request, record, response and fixture shapes and
references upstream schemas by ID. `fixtures.json` supplies complete inputs and
literal expectations. The evaluator computes results independently of expectations,
then flips every verdict and replaces every denial error to assert rejection of
all mutants. Invalid scope, delivery and durable-value cases are also checked.
Rotation fixtures represent distinct attempts with different backend versions.

`pnpm run test:contracts` discovers `host-secret-grant-api.contract.test.mjs` through
the root harness. The harness explicitly requires this file and fails if it is
missing or excluded, so deleting the suite cannot silently pass. No dependencies
are added. `pnpm run lint` validates the documentation.

This implements STO-02 acceptance criteria 3 and 4 and FR-STO-04. Design authority
is the change request's host capability model, ADR 0006 (pool identity/OpenBao) and
ADR 0010 D5/D10 (OCI credential delivery and rotation) in falcone-serverless.
ADR 0006 remains Proposed: consumers must wait for acceptance before pinning v1.
R3 merge requires a second reviewer and operator approval. This change activates
no grants. Before adoption, revert this directory and its required-suite entry to
roll back; after adoption publish a corrected v1.x. Storage events, grant approval,
OpenBao configuration and runtime implementations are outside this contract.
