# Synchronous invoke refusal mapping 1.4.0

This revision for #2294 (non-production beta) adds the refusal of a native-selected synchronous
invoke in a workspace that no Functions pool serves. `refusals.v1.4.json` is the normative fixture
set; `openapi.v1.4.yaml` documents it on the invocation route's 409 response.

| Synchronous invoke rejection | HTTP status | Code | detail | retryable |
| --- | --- | --- | --- | --- |
| No Functions pool serves the workspace | 409 | NO_FUNCTIONS_POOL | `{}` | false |

The message is `No Functions pool serves this workspace, so the function cannot run here yet.` The
`no_functions_pool` fixture defines the complete `ErrorResponse` envelope. No worker is called, no
activation is recorded, and no other workspace's pool is used.

## Compatibility

1.4.0 adds the explicit `NO_FUNCTIONS_POOL` exception to the `ErrorResponse.code` pattern and
extends the description of the invocation route's 409 response. It retains every other 1.3.0 schema,
operation and refusal case unchanged. The frozen 1.0.0 to 1.3.0 artifacts remain intact, and a
consumer pinned to 1.3.0 must adopt 1.4.0 before it validates this refusal.

This repository change does not assert that external review, publication or acceptance occurred.
