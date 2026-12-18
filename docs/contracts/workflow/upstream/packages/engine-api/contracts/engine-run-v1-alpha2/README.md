# ctr-engine-run-api v1-alpha2 — draft owner contract (#431)

Replaces draft 022e091e-0923-465e-9d1a-a1df035b67eb. Contract transport version
remains v1. This is a new immutable candidate pin; engine-run-v1 and its manifest
remain unchanged. Draft until administrator acceptance and publication approval.
Import this directory's schema.json, fixtures.json, identity.json and manifest.json,
plus the exact CON-01 alpha2 path recorded in the manifest. Hashes are SHA256 of
raw bytes. The manifest also pins the predecessor and provenance artifacts.
The predecessor README's acceptance, version, mapping and unsupported-operation
rules continue to apply except its unresolved identity choice is replaced below.

## GET unavailable

GET /runs/{runId} can return 503 {"reason":"read_unavailable"}, validated by
GetUnavailable. POST's RetryableUnavailable remains commit_not_performed and
means a known non-commit only. A failed GET says nothing about a POST commit,
existence or terminal state; it is distinct from scoped 404 not_found.
Retry the same GET using bounded exponential backoff and jitter, against the
recorded backend, with fresh authorized identity as needed. Never create a
replacement run or switch backend. No Retry-After header is required.

CON-01's new exact example is
packages/contract-fixtures/fixtures/runs/alpha2/get-unavailable.json.
It is labelled NEW ALPHA FACADE RESPONSE, not legacy behavior. The saved
source-derived get.json at Falcone 47674add95223e6ccd7f6f0dcd11106469a0a30e
cites flow-executor.mjs 1053–1089 and server.mjs 813–814, lists 503 and a generic
envelope but has no GET error example body. The separate cancellation example
cannot establish a GET observation. These saved artifacts and hashes are evidence
of that absence in the available legacy record; no upstream file hash or fresh
upstream inspection is invented. The newly authored facade body maps native
read_unavailable to WORKFLOW_BACKEND_UNAVAILABLE with the supplied message.

## Signed facade identity (normative)

One configured Falcone facade authenticates the user and verifies tenant/workspace
membership, flow ownership and start/read permission before signing. One compact
JWS in exactly one Authorization: Bearer <compact-JWS> header is the sole identity
carrier, over TLS. No cookies, query/body identity or arbitrary forwarded headers
confer identity. No unsigned or trusted-header mode exists.

identity.json defines placeholders only. Administrators must supply exactly one
issuer, audience, facade caller subject, key ID and trusted Ed25519 public key.
The facade holds the corresponding signing key outside this repository. Do not
fetch keys from token-supplied jku/x5u, accept embedded jwk, select arbitrary keys,
or accept algorithm negotiation. Protected header must contain only alg=EdDSA,
typ=JWT, kid equal to the configured key ID. Reject malformed/noncanonical base64url,
invalid signatures, duplicate header/claim names and unsupported header fields.

Claims iss, aud and sub are exact nonempty strings matching configured issuer,
audience and facade caller respectively (aud arrays are refused). tenantId,
workspaceId and actorSubject are nonempty strings verified by that facade; the
signature binds all three to the service caller. iat, nbf and exp are integer UTC
NumericDates: nbf=iat, 0 < exp-iat <= 60 seconds. At verification time require
iat <= now+5, nbf <= now+5 and now < exp+5 (five-second maximum clock skew).
Missing/incomplete scope, expired or altered assertions and wrong caller, issuer,
audience or key must return 401 before any database access. Invalid assertions
never fall back to request headers. All other unknown claims are refused in this
alpha profile. Never persist or log assertions. Replay within the finite lifetime
is possible; POST still uses scoped idempotency. This is not a one-use token.

Engine adapters derive VerifiedScope and actor audit context only after verification.
Bind SQL/plan access to tenant/workspace and flow/version/hash; Falcone must bind
public flow and backend mapping to the authorized run, including reads. Out-of-scope
reads remain indistinguishable 404. Importing these files is not enforcement.

## Remaining gates and evidence

packages/engine/src/runs/index.ts currently takes typed VerifiedScope, without
cryptographic service authentication or actor audit binding. startRun returns
200/201/409/422; getRun returns 200/404. Neither emits 503; database failures throw.
An engine HTTP adapter must implement validation, refusal-before-SQL, safe error
translation (POST only for proven non-commit), and redacted terminal serialization.
No runtime code is changed here. The predecessor snapshot is historical evidence,
not a claim that current handlers match every pinned response.

gntik-ai/falcone #2173 must import these exact artifacts unchanged; #2163/#2164
own facade signing, public mapping, routing and response translation. These remain
findings/gates in Falcone, not workarounds here. Administrator-provided staging
issuer/audience/caller/key configuration, second security review and explicit
operator approval remain mandatory before deployment. Tests use ephemeral in-memory
keys and a test-only signer/verifier, never runtime authentication. No working
endpoints or staging qualification is claimed. Existing PostgreSQL and publication,
start/status tests remain intact; no staging access is required for this contract.

After merge record actual merged commit, this version, manifest hash, paths and
actual test output in the consumer review; a merge commit cannot be known in advance.
Consumer import and the next #2173 attempt are outstanding external verification.
Before adoption revert additions via review; after adoption retain pins and fix
forward. No run data, deployment or credentials are changed.
