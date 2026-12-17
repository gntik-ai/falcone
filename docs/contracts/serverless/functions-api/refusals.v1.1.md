# Functions manifest refusal mapping 1.1.0

This contract revision for #2150 is proposed for review and publication before
issue #1363 adoption. `openapi.v1.1.yaml` retains the 1.0.0 routes and error envelope;
its only schema change adds three extensible provisioning failure reasons.
`refusals.v1.1.json` is the normative response fixture set. Correlation IDs,
request IDs, timestamp and requested action resource are illustrative envelope
context; they must never incorporate catalog lookup results.

| #1363 rejection | HTTP status | Code | detail.reason |
| --- | --- | --- | --- |
| Catalog base absent or invisible | 404 | GW_BASE_UNAVAILABLE | base_unavailable |
| D8 eligibility check denies the operation | 409 | GW_BASE_INELIGIBLE | base_ineligible |
| Missing BYO authorization | 403 | GW_BYO_NOT_AUTHORIZED | byo_not_authorized |
| OCI execution not authorized | 403 | GW_OCI_NOT_AUTHORIZED | oci_not_authorized |
| Visible disabled base | 409 | GW_BASE_DISABLED | base_disabled |
| Visible eligible base differs from pinned digest | 409 | GW_BASE_MISMATCH | base_mismatch |

Every response has `retryable: false`. Provisioning `failureReason`, when
reported, is the corresponding `detail.reason`. Consumers must handle unknown
extensible reasons as generic non-retryable failures. The new reasons do not
reuse disabled (a lifecycle state), mismatch (a digest comparison), or OCI
execution authorization to mean something different. BYO authorization is a
separate permission, including for a WASM BYO base.

## Non-disclosure and lifecycle boundaries

Authorization gates precede catalog lookup. For catalog lookups, absence and
visibility filtering precede lifecycle or digest checks. An invisible disabled,
retired or digest-mismatched entry therefore returns exactly the same public
status, message, detail and envelope shape as absence. No catalog identity,
digest, lifecycle, replacement, allowlist or existence hint may be appended.
The resource is the requested action, never a resolved catalog entry. For equal
request context, absent and invisible response bodies are byte-identical.
The catalog read API's `BASE_CATALOG_NOT_FOUND` body is not a Functions error
and must not replace the Functions envelope.

D8 remains the authority for eligibility: this mapping does not redefine its
policy or enforce lifecycle transitions. At any eligibility boundary (including
`window_end`), an allowed D8 result emits no refusal; a denied result maps to
`base_ineligible`. This holds immediately before, exactly at, and immediately
after the boundary, for both new manifests and existing pinned deployments.
A visible disabled result retains `base_disabled`; a permitted visible base
with a different digest retains the original `base_mismatch` response unchanged.
Draft, deprecated and retired eligibility denials use `base_ineligible`, without
adding lifecycle-specific reasons. Consumers must pass their D8 decision into
this mapping rather than infer eligibility from this document.

## Publication, transition and rollback

The 1.0.0 artifact and fixtures remain immutable. 1.1.0 uses the existing minor
version rule: new values only in the extensible `failureReason` enum; error codes
and detail reasons already have open string schemas. No route, status schema,
base kind, runtime mode or existing code meaning changes.

Before deploying #1363, publish the reviewed 1.1.0 artifacts and obtain an
administrator's acceptance of this explicit scope update to #1363: replace its
frozen Functions 1.0.0 restriction with an exact 1.1.0 pin and permit the three
new refusal reasons in this table. This repository change does not assert that
external review, publication or administrator acceptance has occurred. Until
then #1363 must not adopt these mappings or invent fallback codes. Existing
1.0.0 consumers keep their pinned meanings; upgraded consumers must tolerate
unknown extensible reasons before activation.

Post-publication, record the published version (1.1.0), administrator acceptance,
consumer pin and the results of `node --test
 tests/contracts/functions-api-refusals.contract.test.mjs` and
`pnpm test:contracts` in the deployment record. The exhaustive seven-case table
lets #1363 consume a code for every rejection without creating one locally.
Rollback before adoption by reverting publication selection. After adoption,
retain both versions and supersede the revision or roll back the consumer and
its pin together; never redefine a code for a pinned consumer. Runtime
enforcement, catalog visibility and D8 policy changes remain outside #2150.

## Repository verification

On 2026-12-17, the 1.1.0 refusal mapping and retained 1.0.0 contract passed
117 focused Functions contract tests. `pnpm test:contracts` passed with 1,397
passing tests and 17 skips; `pnpm lint` passed. This is repository conformance
evidence, not a record of publication or consumer deployment. The exact seven
rejection mappings above cover the #1363 cases without introducing consumer-local
codes. `refusal-boundaries.v1.1.json` records D8 input/output boundary vectors;
these test the mapping, not D8 enforcement.
