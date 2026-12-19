# Synchronous invoke revision refusal mapping 1.3.0

This revision for #2198 defines the response that #2162 must consume when a
native-selected synchronous invoke cannot resolve the selected function revision
within the caller's verified tenant and workspace. `refusals.v1.3.json` is the
normative fixture set; `openapi.v1.3.yaml` supplies the unchanged `ErrorResponse`
schema and documents the mapping on the invocation route's existing 404 response.

| Synchronous invoke rejection | HTTP status | Code | detail.reason | retryable |
| --- | --- | --- | --- | --- |
| Selected revision missing | 404 | GW_REVISION_UNAVAILABLE | revision_unavailable | false |
| Selected revision outside verified tenant/workspace scope | 404 | GW_REVISION_UNAVAILABLE | revision_unavailable | false |

Both use message `The selected function revision is unavailable.` and the exact
same public body for equal request context. The envelope contains `status`,
`code`, `message`, `detail`, `retryable`, `requestId`, `correlationId`, `timestamp`
and `resource`, as illustrated in both fixtures. Resource identifies the requested
action and invocation path, never a resolved revision or another scope. Request
context fields must not depend on lookup results. Do not append existence,
ownership, revision identity or catalog metadata. Verified scope comes from
authenticated context, never caller-supplied scope claims. This is a fail-closed
refusal; no invocation or successful activation is implied.

## Existing meanings and compatibility

No documented existing code fits this condition. `ACTION_NOT_FOUND` describes
action lookup (see the action delete and rollback architecture documents), not
revision lookup, and does not satisfy the public `ErrorResponse.code` pattern.
`GW_BASE_UNAVAILABLE` remains reserved for an absent or invisible catalog base,
with `detail.reason: base_unavailable`. Disabled, mismatch and authorization codes
also retain their existing meanings. None is a fallback for revision lookup.

1.3.0 explicitly adds this response mapping to the open string code/reason
catalog, without changing a schema property, route, HTTP status or existing code
meaning. This is a compatible minor revision: the code schema already accepts
`GW_REVISION_UNAVAILABLE`; no enum is widened. It retains all 1.2.0 schemas and
operations and all 1.1.0 refusal cases unchanged. No provisioning failure reason
is added: this mapping concerns synchronous invoke only. The frozen 1.0.0,
1.1.0 and 1.2.0 artifacts remain intact.

## Publication and consumer pin

Issue #2162 must pin ctr-functions-api **1.3.0**, `openapi.v1.3.yaml` and this refusal
mapping/fixture set. Its instruction to introduce no error code means consuming
this published response unchanged, rather than inventing a consumer-local code
or repurposing an earlier one.

Before #2162 adopts the mapping, publish the reviewed 1.3.0 artifacts and obtain
administrator acceptance of its exact version pin and scope update, following
the acceptance gate recorded for #1363 in `refusals.v1.1.md`. This repository
change does not assert that external review, publication or acceptance occurred.
Record publication, acceptance, the consumer pin and contract/lint results on
the issue, and notify #2162 of this mapping before its next run. Until that gate
is satisfied, #2162 must not adopt it or invent a fallback.

Merge changes contract text, fixtures and tests only. Runtime invoke, admission,
adapters and staging behavior are unchanged. Staging synchronization and health
verification belong to deployment, not these contract fixtures. Revert before
consumer adoption; after adoption retain the pinned artifacts and supersede with
a new revision rather than redefining this response.
