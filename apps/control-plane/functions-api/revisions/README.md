# Immutable revision creation

`createRevisions(db)` consumes the queryable storage interface delivered by
issue #2147 at `4fb314ae351ce79fa53f10f7625e6faee2994dc9`. It belongs to the
Functions API in the repository's `apps/` layout.

`deploy(scope, inputs)` records a fully resolved v2 deployment, generating a
fresh revision ID for every call, including identical inputs. The caller supplies
verified tenant/workspace/function scope and explicit runtime mode, base, digests,
SBOM and provenance references. OCI records also require a function image digest.
Validation comes from the pinned v2 storage adapter; no fields are inferred.
`get(scope, revisionId)` returns the recorded contract value, including historical
v1 values without upgrading them. `update()` always rejects.

The contract commit is `23b0b5f2cf4495931762fc49c042d7c10df78256`.
Schema and fixture paths and SHA256 hashes are retained in
`../../revision-storage-pin.json` and checked on module load. Storage's published
identity digest stays unchanged; unique deploy IDs cover artifact-only changes
as well as code, profile, engine, WASI, interface, configuration, mode, base and
image changes.

This is an internal revision boundary, with no new HTTP route, rollout, queue,
run or OCI execution enablement. The frozen Functions API contract has no
revision retrieval route; contract tests exercise this boundary's returned
records and check mode/base compatibility with its configuration schemas.
No migration or historical backfill is performed.
