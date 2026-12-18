# Pool desired-state v1

`ctr-pool-desired-state` v1 is a read-only projection of authoritative PostgreSQL
state for a tenant/profile pool. The schema URI is
`https://falcone.dev/contracts/serverless/pool-desired-state/v1`.
`config` contains pool identity and explicit runtime mode, fenced by
`config_generation`. `routing` contains routed revision references, fenced by
`routing_generation`. References resolve within the config tenant and pool
profile/runtime mode. Array order is significant. No replica-count field is
allowed at any contract section; the scaler alone writes replicas.

A producer update supplies both expected generations. Reject it unless both
match current values. For each changed section increment its generation by
exactly one; leave an unchanged section's generation unchanged. Generations are
nonnegative safe integers; overflow is rejected. Compare section contents using
canonical JSON, not property insertion order. Both checks and the update must
be atomic in the later producer implementation.

A consumer rejects a projection if either generation is lower than last applied,
even if the other is higher. If both equal, accept only identical canonical
content digests as a no-op; reject different content. Otherwise apply the
projection. The first valid projection initializes the consumer's last-applied
state. Consumers never write generations, attempt state or replicas back.

Canonical JSON recursively sorts object keys, preserves array order and uses
JSON primitive encoding. The digest is SHA256 of its UTF-8 bytes over the entire
projection. Validate the schema before invoking the reference rules in
`reference.mjs`; persist accepted content and both generations together.
The reference is executable contract evidence, not a running producer or
controller. Revision identity is also exposed there for fixture tests.

`../dep-02.manifest.json` pins versioned schemas and fixtures. Its publication
commit is the immutable distribution pin. V1 revision artifacts retain their
original predecessor commit and hashes. No queue or run is started. PostgreSQL
migrations, revision creation, reconciliation, canaries and OCI pools remain
outside this change. Conservative fencing follows the design; ADRs 0007 and
0009 remain Proposed.
