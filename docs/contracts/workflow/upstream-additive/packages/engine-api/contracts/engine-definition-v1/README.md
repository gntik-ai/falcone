# ctr-engine-definition-api v1 — minimal alpha pin

This replaces draft d0210a70-5548-4f9d-9731-01a22e1e802c. This repository
is the authority for this minimal contract; no absent external description is
required. Import the named `ctr-engine-definition-api/v1` from `contract.mjs`,
`schema.json`, `fixtures.json` and `manifest.json` in this directory. All schema
references resolve offline. Fixtures are authored examples, not HTTP observations.
No handlers, database publication or deployment are delivered here.

## Transport

Select contract v1 in adapter configuration. JSON bodies/responses, no query
parameters. POST `/definitions` takes PublishRequest; returns 201 Publication on
first publication, 200 the identical Publication on repeat, 409 Refusal with
immutable_version_conflict for changed contents at an existing scoped version.
GET `/definitions/{flowRef}/plans/{compiledPlanHash}` returns 200 Publication or
404 Refusal not_found for both absent and out-of-scope hashes. URL-encode each
path segment; GetRequest describes decoded path fields, not a GET body.
Malformed requests return 400 invalid_request; unsupported DSL versions/nodes and
invalid sequence bindings return 422 unsupported_version, unsupported_node or
invalid_sequence. Missing verified context returns 401 identity_required before
any lookup. No partial publication is allowed. Only committed publication may be
reported as successful. Transport failures must not claim publication success.

## Trust and immutability

The existing identity policy in docs/architecture.md (public facade boundary and
execution sequence) and contracts/engine-run-v1/README.md applies. The facade
verifies identity, tenant/workspace membership, flow ownership and publish/read
permissions. The engine authenticates the facade and receives verified tenantId,
workspaceId and actorSubject through integrity-protected context. Scope schema
validation does not authenticate a caller. Bodies, query strings and arbitrary
headers cannot supply scope. Never store raw tokens or secrets. Service auth,
issuer/audience and context carrier remain explicit administrator approval gates;
this contract does not relax them. Security review and operator approval precede
runtime integration.

An immutable publication is keyed by (tenantId, workspaceId, flowRef,
definitionVersion). Lookup, conflict and replay checks must be confined to that
scope. The oracle takes a record containing verified scope and publication;
records outside the requested scope/version are ignored for publication and
refused on get. Matching records are recompiled and hashes verified before use;
corruption throws an internal error and must never be reported as success.
The oracle is not a storage API. Publication and both digest indexes commit atomically. No overwrite, delete
or mutable alias is specified. Knowledge of a hash grants no permission. Changing
actorSubject alone does not change content identity. Different scope, flow or
version changes both hashes. Prior records must be verified against recomputed
hashes before use; matching supplied digest strings alone is insufficient.

## DSL, compilation and hashes

DSL apiVersion `v1.0`, opaque immutable definitionVersion and transport contract
`v1` are separate versions. This alpha projection accepts only a nonempty sequence
of uniquely named functions.invoke tasks. Each target is an explicit opaque
function reference resolved under Falcone policy in the verified scope, never
code or credentials. Input is either a JSON literal (including null) or the entire
immediately preceding output. The first task cannot bind previous_output. No
expressions, implicit targets, defaults, branches or parallelism are accepted.
The wire projection is specified by Definition, not a claim of full DSL parity.

For #177, validation checks schema plus unique IDs and binding semantics;
compilation deterministically lowers that validated sequence into Plan. Neither
step publishes. There is no separate validate/compile HTTP route in this pin.
Compilation preserves target, task type and input exactly; dependencies reference
the immediately preceding operationId. Interpreter version is alpha-sequence-v1.
#418/#419 must consume these target-bearing nodes; current run task plumbing does
not yet propagate targets, and is not qualified by this contract-only change.

Canonical JSON uses recursive UTF-16 code-unit sorting of object keys, original
array order and ECMAScript JSON.stringify scalar serialization, UTF-8 bytes,
no whitespace or Unicode normalization. Inputs must be JSON values; duplicate
object keys must be rejected by the transport parser before validation. Nonfinite
numbers and non-JSON values are invalid. Hash is lowercase SHA256 with `sha256:`
prefix. contract.mjs defines the exact domain envelopes: definitionHash covers
identity plus Definition, compiledPlanHash covers identity plus Plan. Identity
contains contractVersion, tenantId, workspaceId, flowRef and definitionVersion.
Actor is excluded. No caller-supplied digest is trusted on publication.

Run contract StartRunRequest uses exactly flowRef, definitionVersion and this
compiledPlanHash under the same verified tenant/workspace. Persist the plan with
that hash and interpreter version; never reinterpret an existing run. This pin
adds no run input field and does not change the immutable run-contract artifacts.

## Adoption and evidence

manifest.json pins repository-relative paths and SHA256 raw bytes. The check script
pins the manifest itself. Consumers #417/#418/#419 must record the eventual merged
commit alongside version, paths and manifest digests; the merge commit is unknown
until merge and must not be fabricated here. Root typecheck and test execute
independent positive/negative fixtures, semantic compilation checks and manifest
verification. These tests establish no working HTTP publication, runtime terminal
proof or staging readiness. Deliver contract through review first; runtime proof
is separate. Revert unused artifacts through review; after adoption retain v1 and
fix forward without altering stored plans or runs.

Beta graph publication is additive: `{apiVersion: "v1.0", graph: {inputs?, nodes}}`
uses `beta-graph-v1`. Exactly one of graph or sequence is permitted. Named
`unsupported_node` refusals may include `node`. The offline compiler covers graph
structure, CEL parsing and canonical hashes; alpha fixtures remain unchanged.
See [the graph format and complete example](../../../engine/src/graph/README.md).
