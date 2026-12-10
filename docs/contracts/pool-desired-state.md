# ctr-pool-desired-state v1

| Field | Value |
| --- | --- |
| id | ctr-pool-desired-state |
| version | 1 |

PostgreSQL is authoritative for desired pool state. The controller reads it
through the read-only Falcone API over HTTP and never queries PostgreSQL directly.
The native pool scaler is the sole writer of replica counts. Pool objects forbid
`replicas`, `minReplicas` and `maxReplicas`.

## Transport and scope

- `GET /internal/v1/pool-desired-state` returns a JSON object with `pools`
  (an array of pool objects) and `cursor` (an opaque string). The optional
  `since=<cursor>` query parameter requests changes. Without it, the API
  returns a complete snapshot of the caller's current scope.
- `GET /internal/v1/pool-desired-state/{pool_id}` returns one pool object.
- **PDS-AUTH-AUD**. The caller sends a Keycloak service-identity bearer token
  in `Authorization: Bearer <token>`. The API verifies the token under the
  [platform service identity contract](platform-service-identity.md), including
  its signature, issuer and audience for the Falcone internal API.
- **PDS-SCOPE-NS**. The API resolves namespace bindings from the verified
  caller identity on each request. The list includes only pools in the caller's
  verified bound namespaces. The single-pool read denies access outside those
  bindings and returns no pool fields for a denied request.

| HTTP status | Meaning |
| --- | --- |
| 401 | Missing or invalid service identity. |
| 403 | The requested pool's namespace is outside the caller's verified bindings. |
| 404 | Unknown pool ID. |
| 410 | Expired cursor, including one whose original namespace scope has changed. |

## Ordering and recovery

- **PDS-GEN-MONO**. Each pool's generation strictly increases on every desired
  state change. The controller ignores any generation lower than the generation
  it has already applied for that pool ID. Pool IDs are never reused.
- **PDS-TX-ATOMIC**. The desired state write, generation bump, collection sequence
  assignment and corresponding outbox row commit in one PostgreSQL transaction.
- **PDS-CURSOR**. `change_seq` is one collection-wide sequence across pools and
  namespaces. For a nonempty response the cursor represents the highest
  `change_seq` served. A read with `since` returns visible pool records with
  higher `change_seq` in ascending order, through a commit-safe watermark.
  Full and delta reads use a consistent view of desired state through the
  watermark. The watermark MUST exclude any sequence at or beyond an
  unresolved transaction that could still commit a change there.
  A sequence allocation alone cannot establish that watermark. An empty delta
  echoes the input cursor. An empty full snapshot uses its commit-safe watermark
  as the starting position. A cursor issued by a full snapshot also records
  coverage through that snapshot's watermark for expiry checks. A pool in the
  `deleting` lifecycle remains eligible for list results until its cleanup
  obligations complete. If cleanup completed
  and the deleting record is gone before a cursor has covered that change,
  the API returns the expired-cursor response for the affected scope.
- **PDS-RELIST**. After restart or an expired-cursor response, the controller
  discards its cursor, re-lists all pools in scope and resumes polling from
  the new cursor. It reconciles from the full snapshot, which supersedes any
  cached list membership. If the API cannot guarantee a complete delta for a
  cursor and current binding scope, it returns the expired-cursor response.
  Recovery uses the same HTTP transport.

## Pool modes and schema

**PDS-MODE**. A `wasm` pool serves its tenant and profile. An `oci` pool serves
exactly one revision. For OCI, `worker_image` is the trusted shim and
`function_image` points to the revision image in the configured platform mirror.
The API ensures mirror membership before returning the image. Both modes use
the same profiles. A catalog base uses `id` in `name@version` form and its
resolved digest. A BYO base records the image digest, verified signer identity
and attestation reference.

`per_replica_capacity` counts concurrent executions per replica.
`execution_budget` and `drain_budget` are durations in milliseconds.
`pod_resource_budget` describes the total OCI pod budget in millicores and bytes.
`cleanup_obligation_ids` lists the obligations associated with the pool and is
empty when there are none.

The JSON block contains the pool schema and the canonical example. The example
uses placeholder identifiers and an illustrative mirror host.

```json
{
  "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "pool_id", "tenant_id", "workspace_id", "namespace", "worker_image",
      "profile", "per_replica_capacity", "execution_budget", "drain_budget",
      "generation", "change_seq", "lifecycle", "cleanup_obligation_ids",
      "runtime_mode"
    ],
    "properties": {
      "pool_id": { "$ref": "#/$defs/nonemptyString" },
      "tenant_id": { "$ref": "#/$defs/nonemptyString" },
      "workspace_id": { "$ref": "#/$defs/nonemptyString" },
      "namespace": { "$ref": "#/$defs/nonemptyString" },
      "worker_image": { "$ref": "#/$defs/pinnedImage" },
      "profile": { "enum": ["interactive", "analysis"] },
      "per_replica_capacity": { "type": "integer", "minimum": 1 },
      "execution_budget": { "type": "integer", "minimum": 1 },
      "drain_budget": { "type": "integer", "minimum": 0 },
      "generation": { "type": "integer", "minimum": 1 },
      "change_seq": { "type": "integer", "minimum": 1 },
      "lifecycle": { "enum": ["active", "suspended", "deleting"] },
      "cleanup_obligation_ids": {
        "type": "array",
        "items": { "$ref": "#/$defs/nonemptyString" }
      },
      "runtime_mode": { "enum": ["wasm", "oci"] },
      "revision_id": { "$ref": "#/$defs/nonemptyString" },
      "function_image": { "$ref": "#/$defs/pinnedImage" },
      "base": { "$ref": "#/$defs/base" },
      "container_contract_version": { "$ref": "#/$defs/nonemptyString" },
      "pod_resource_budget": {
        "type": "object",
        "additionalProperties": false,
        "required": ["cpu_millicores", "memory_bytes"],
        "properties": {
          "cpu_millicores": { "type": "integer", "minimum": 1 },
          "memory_bytes": { "type": "integer", "minimum": 1 }
        }
      }
    },
    "if": { "properties": { "runtime_mode": { "const": "oci" } } },
    "then": {
      "required": [
        "revision_id", "function_image", "base", "container_contract_version",
        "pod_resource_budget"
      ]
    },
    "else": {
      "properties": {
        "revision_id": false,
        "function_image": false,
        "base": false,
        "container_contract_version": false,
        "pod_resource_budget": false
      }
    },
    "$defs": {
      "nonemptyString": { "type": "string", "minLength": 1 },
      "digest": { "type": "string", "pattern": "^sha256:[0-9a-f]{64}$" },
      "pinnedImage": {
        "type": "string",
        "pattern": "^[^@\\s]+@sha256:[0-9a-f]{64}$"
      },
      "base": {
        "oneOf": [
          {
            "type": "object",
            "additionalProperties": false,
            "required": ["kind", "id", "digest"],
            "properties": {
              "kind": { "const": "catalog" },
              "id": {
                "type": "string",
                "pattern": "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?@(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$"
              },
              "digest": { "$ref": "#/$defs/digest" }
            }
          },
          {
            "type": "object",
            "additionalProperties": false,
            "required": ["kind", "image_digest", "signer_identity", "attestation_ref"],
            "properties": {
              "kind": { "const": "byo" },
              "image_digest": { "$ref": "#/$defs/digest" },
              "signer_identity": { "$ref": "#/$defs/nonemptyString" },
              "attestation_ref": { "$ref": "#/$defs/nonemptyString" }
            }
          }
        ]
      }
    }
  },
  "example": {
    "pool_id": "pool-demo",
    "tenant_id": "tenant-demo",
    "workspace_id": "workspace-demo",
    "namespace": "workspace-demo-functions",
    "worker_image": "mirror.example.invalid/falcone/oci-shim@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "profile": "interactive",
    "per_replica_capacity": 1,
    "execution_budget": 30000,
    "drain_budget": 45000,
    "generation": 3,
    "change_seq": 42,
    "lifecycle": "active",
    "cleanup_obligation_ids": [],
    "runtime_mode": "oci",
    "revision_id": "revision-demo",
    "function_image": "mirror.example.invalid/tenant-demo/function@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    "base": {
      "kind": "catalog",
      "id": "node@1.2.3",
      "digest": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
    },
    "container_contract_version": "1",
    "pod_resource_budget": { "cpu_millicores": 500, "memory_bytes": 268435456 }
  }
}
```

Publish incompatible changes under `/internal/v2` alongside v1. Keep the v1
contract stable for existing consumers.
