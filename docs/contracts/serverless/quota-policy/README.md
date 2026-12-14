# ctr-quota-policy v1.1

Revision v1.1 adds optional `invocations_per_second`: admitted invocations per
second, independent of `slots.total`, `websocket.connections` and
`websocket.messages_per_minute`. Absence means no invocation-rate limit; zero
expresses a zero limit. There is no numeric default, throughput guarantee or
scaler input. This contract defines and resolves policy only, without enforcement.
Resolution preserves this field when configured and leaves it absent otherwise.

The v1 schema is retained unchanged. The v1.1 schema accepts all v1 documents
unchanged; `schema_version: 1` identifies the compatible major version.
The two `v1.1-*.json` fixtures demonstrate absent and configured invocation limits.

Quota policies are complete records, never partial patches. Unknown fields are
rejected. All numeric limits are finite nonnegative safe integers; queue bounds
are required for both classes. WebSocket, build, storage and long-running limits
are independent of execution slots. `runtime_mode` selects wasm or oci; both use
the same slot budget. No OCI capacity caps are defined here.

Consumers must register the `reservationsWithinTotal` boolean schema keyword:
when true, `slots.interactive <= slots.total - slots.batch` must hold. Standard
JSON Schema cannot express sibling arithmetic. The reference validator is
`apps/control-plane/quota-policy.mjs`; compiling with an unknown-keyword error
is safer than silently ignoring this constraint. Enabled policies also require
at least one interactive slot. Schema defaults are annotations, not mutations.

Each usage category occurs exactly once and names a Falcone charging rule using
`falcone:` followed by a lowercase letter and lowercase letters, digits, dots,
underscores or hyphens (maximum 128 characters). These are identifiers only.
This contract does not emit usage or enforce admission.

The control plane stores new `serverless_plan_quota_policies` and
`serverless_tenant_quota_policies` records without modifying existing plan fields.
Operator-only store functions validate full policies. The existing active plan
assignment selects the plan policy. Resolution uses tenant policy, then plan
policy, then the built-in 20-slot policy. A separate tenant enablement record is
required: absent or disabled tenants receive disabled policies with zero slots.
A disabled selected policy also grants zero slots. The GET-only
`/v1/tenant/serverless/quota-policy` uses verified caller identity, refuses a
conflicting tenant selector, and exposes no configuration write route.
