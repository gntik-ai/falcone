# Host event publish API contract v1

Contract ID: `ctr-host-event-publish-api`. Provider: Falcone admission.
Version: 1. Consumers pin v1; incompatible changes require a new version.
This contract precedes EVT-01.t7 (endpoint) and EVT-01.t8 (binding); neither is implemented here.

## Transport and request

`POST /internal/v1/host/events/publish` is an internal HTTP endpoint reachable only inside the cluster
network, never a public gateway route. Request and response media type is `application/json`.
The trusted host binding authenticates with the per-attempt execution credential using the
`Authorization: Bearer <execution-credential>` header. Credentials remain in host memory and MUST NOT
enter guest code, payloads, logs, traces or fixtures. An opaque guest handle is not an HTTP credential.

The request has required fields `destination`, `type`, `payload` and `sequence`.
`destination` and `type` are nonempty strings. `destination` is a literal granted destination name,
not a URL, tenant-qualified topic or pattern. In capability-grants v1 it matches an exact `scope.topics`
entry on an `event` grant with interface `falcone:host/events@0.1.0`. No wildcard expansion, prefix
matching or fallback to another workspace is allowed. Resolve that name only in the verified workspace;
the resolved resource MUST belong to that tenant/workspace or publication is denied.

`payload` is any inline JSON value, including null. Its limit is **262144 bytes (256 KiB)**, inclusive,
measured as UTF-8 bytes of `JSON.stringify(payload)` after parsing (without whitespace formatting).
References to external payload objects are not supported. The whole UTF-8 request body is limited to
270336 bytes (264 KiB), inclusive, before parsing; larger bodies return `payload-too-large`.
`sequence` is a positive safe integer (1 through 9007199254740991) assigned by the trusted binding,
starting at 1 per attempt and incrementing for each new publication. Guests cannot choose it.
Malformed JSON, missing fields, invalid field types and unknown fields return `invalid-request`, except
top-level `tenant`, `workspace`, `tenantid` and `workspaceid`, which are accepted and ignored.
The same names anywhere inside payload remain opaque data and MUST NOT select scope.

## Authentication and scope

Consumes [`ctr-execution-credential` v1](serverless/execution-credential/README.md)
(falcone-serverless:SEC-03.t1) and its pinned `ctr-capability-grants` v1 definitions.
Falcone MUST verify the credential and current attempt using that contract, including issuer, audience
`falcone:host`, lifetime, active holder/attempt binding, revision binding and canonical grant membership.
The full requested event grant MUST be in both `allowed_capabilities` and the revision's `pinned_grants`;
destination membership is an additional operation check, never a substitute for full grant verification.
Network location alone grants no authority. All credential failures fail closed before publication.

Tenant, workspace, attempt and revision come only from the verified credential and trusted invocation
context. Request fields and headers MUST NOT supply verification context or choose revision grants.
In particular, ignored request scope fields MUST NOT be forwarded as `guest_scope` to the execution
credential verifier; its optional guest-scope mismatch rule is unchanged. Forged payload scope fields
cannot change the destination resource, recorded scope or accepted event identifier.

The credential has no logical invocation key claim. Falcone resolves the verified `activation` to its
trusted invocation record to obtain the stable logical invocation key; absence or mismatch fails closed
as `expired-or-stale-credential`. Never add a caller-supplied claim or infer the key from payload data.
Platform service identity remains governed by `ctr-platform-service-identity`, as consumed by the
execution credential contract; this API defines no additional identity format or bypass.
The request is not a CloudEvents envelope. Envelope construction remains owned by
[`ctr-cloudevents-envelope`](cloudevents-envelope.md); payload attributes never become trusted envelope scope.

## Acceptance, recording and deduplication

Return HTTP 202 with exactly `{"eventId":"<opaque nonempty event identifier>"}` after durable acceptance.
Acceptance is not downstream delivery. Falcone atomically records the event and its verified tenant,
workspace, logical invocation key, attempt id, revision, resolved destination and publication sequence.
If durable acceptance cannot be established, return `unavailable`; do not invent a successful event id.

The deduplication key is `(tenant, workspace, logical invocation key, attempt id, sequence)`.
A transport retry MUST reuse the sequence and the identical destination, type and payload JSON value
(object key order is insignificant). It returns the original 202 eventId without a second publication.
Reuse of a key with different content returns `publication-conflict`. Authentication and authorization
are checked even for duplicates. Keep deduplication records at least until the attempt deadline and all
credentials for it are invalid. After that, stale credentials reject rather than creating another event.
A new execution attempt has a distinct attempt id and sequence space; this contract does not promise
deduplication of guest side effects across attempts. EVT-02 owns retry, DLQ and replay policy.

## Errors and limits

Errors have exactly `{"error":{"code":"<code>"}}`, without credential or payload details.
The following stable classes never return an accepted event id:

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid-request` | Invalid request shape or encoding. |
| 401 | `expired-or-stale-credential` | Missing, invalid, expired, wrong-audience or stale attempt credential/context. |
| 403 | `denied-destination` | Event grant missing, outside pinned grants, destination ungranted or resource outside verified scope. |
| 409 | `publication-conflict` | Same deduplication key with different content. |
| 413 | `payload-too-large` | Payload or whole request exceeds its byte limit. |
| 503 | `unavailable` | Trusted state, destination service or durable acceptance unavailable. |

For well-formed requests, verify credential/context first, then grants/destination, then payload size,
then deduplication and acceptance. A pre-parse whole-body limit may return 413 first.
An unavailable trusted state MUST NOT be replaced with caller fields or a default destination.
v1 defines no fixed per-attempt publication rate. Deployment admission limits may reject overload as
`unavailable`; they cannot widen grants or weaken size/authentication checks.

## Validation and rollout

Request/response fixtures and a test-only model live in `tests/contracts/host-event-publish-api/`.
The top-level test entry makes them discoverable by `pnpm run test:contracts`.
They exercise the existing execution credential verifier without storing credentials in new fixtures.
Run `pnpm run lint` as well. This contract does not change WIT or implement an endpoint or binding.
R3 requires independent second review and operator approval before merge. Publish v1 before consumers
merge. Revert before consumers pin it; after adoption publish a superseding version instead.
