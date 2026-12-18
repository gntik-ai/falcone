# Revision and route storage

Issue #2147 consumes `ctr-revision-record` v2 from merged PR #2177 at
`23b0b5f2cf4495931762fc49c042d7c10df78256`. The explicit file paths and
SHA256 hashes live in `apps/control-plane/revision-storage-pin.json`.
The adapter verifies schema hashes when loaded; regression tests verify every
pinned artifact, including the v2 fixtures and reference identity implementation.
V1 retains its original schema and predecessor commit from PR #2175.

## Migration and rollback

The existing governance migration bootstrap applies
`packages/provisioning-orchestrator/src/migrations/126-revision-route-storage.sql`.
It creates `function_revisions` and `function_route_generations` without altering
any prior tables or synthesizing revisions from existing function data.
Both tables retain history and reject updates and deletes. The tenant purge
policy explicitly retains them as admission audit history. The migration is
idempotent. Its down section deliberately retains schema and rows: revert
consumers and fix forward. Never drop history or rewrite revision identity.

## Adapter for admission consumers

Import `createRevisionRouteStore(queryable)` from
`apps/control-plane/revision-route-store.mjs`. A PostgreSQL pool or an existing
transaction client can supply the queryable. The caller must authorize scope;
every read and CAS explicitly requires `tenant_id`, `workspace_id`, `function_id`.
Revision identifiers are unique within that scope.

- `insertRevision(record)` validates only the pinned v2 contract and inserts an
  immutable record. Duplicate identifiers fail, including attempts to change
  identity. All contract fields are retained in `record`; storage metadata
  includes contract version, URI, SHA256, producer commit and `identity_digest`.
  The digest matches the pinned contract reference's canonical identity hash.
- `preserveV1(record)` explicitly preserves a v1 record under v1 validation.
  It supplies no v2 identity or artifact references. Normal insertion never
  falls back to this path. Nothing automatically imports or upgrades old rows.
- `getRevision(scope, revisionId)` returns the original record and its metadata,
  or null. This exposes the identity inputs and references needed by #1431 and
  #1368; it does not implement identity copying or admission integration.
- `compareAndSetRoute(scope, { expected_generation, targets,
  cross_mode_opt_in })` returns the new state or null for a stale generation.
  Generation zero means no state yet. Each target has `revision_id` and an integer
  `weight` from zero to 100; nonempty sets sum to 100 and contain no duplicates.
  Empty sets represent no targets. References must resolve to v2 revisions in
  the same scope. Cross-mode target sets and transitions require explicit opt-in.
  This stores weights only; it performs no weighted selection or dispatch.
- `getRouteState(scope)` returns the latest generation or null;
  `listRouteGenerations(scope)` returns history in ascending generation order.

A successful CAS appends exactly one row containing the next generation,
targets, previous targets and explicit cross-mode opt-in. A scoped unique key
arbitrates concurrent writers. Previous targets come from the expected generation,
never caller input. Generation numbers are safe JavaScript integers. Consumers
Issues #1398/#1413 can compose these writes with other admission work using a transaction
client; no additional revision or route DDL is needed.

SQL checks independently validate revision payloads against inline copies of the
pinned schemas. The storage adapter validates references and route shape before
writing. Artifact existence and retention must be checked by the admission
consumer; storage never fabricates or resolves artifact references.

## Verification

`pnpm test:adapters` discovers
`apps/control-plane/test/adapters/revision-route-store.test.mjs`.
Set `DATABASE_URL` to run the real PostgreSQL checks; without it those checks are
explicitly skipped. They use isolated schemas and cover migration reruns,
additive rollback, immutable records, scope isolation, missing fields, stale
generations and eight concurrent CAS writers for each of three generations.
The root discovery regression test verifies this adapter suite is included.
`pnpm test:contracts`, `pnpm test:unit` and `pnpm lint` remain the other gates.

Local PostgreSQL verification exercised both v2 fixtures, compared persisted
identity hashes to the pinned reference and preserved v1 payloads unchanged.
This is storage evidence only. No production admission path is enabled here;
Issue #1368 remains blocked until production admission actually pins a revision.
