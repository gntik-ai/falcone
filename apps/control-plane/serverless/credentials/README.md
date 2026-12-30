# Execution credentials

This library pins `ctr-execution-credential` v1, `ctr-capability-grants` v1
(the v1.1 contract retains v1), and `ctr-platform-service-identity` v2.
It adds no production admission, dispatch or host callers.

## Issuance boundary

`createIssuer(configuration)` returns an asynchronous `issue(request)` function.
Requests carry `serviceIdentity`, `authorization`, `quotaReservation` and positive
`lifetimeSeconds`. These values are inputs to trusted dependencies, never evidence
of authentication or authorization by themselves. There are no permissive defaults.

The host must inject these dependencies:

- `authenticateCaller(serviceIdentity)` verifies the service JWS against configured
  issuer/realm trust, audience, algorithms, client allow-list, times and namespace
  permissions under platform-service-identity v2. It returns an authenticated caller
  or rejects/returns null. Passing an unverified decoded token is forbidden.
- `authorize(caller, authorization)` resolves an existing authorization, bound to
  that authenticated caller. It returns verified `tenant`, `workspace`,
  `pool_profile`, `revision`, `activation`, `attempt`, `audience`,
  `attempt_deadline` and caller-supplied `pinned_grants`. It must not infer grants
  from guest fields. Execution credential v1 intentionally excludes v1.1-only grants.
- `reserveContext(caller, quotaReservation)` resolves an existing quota reservation
  owned by that caller and returns its verified six scope identifiers. All must
  match authorization. This library does not make quota reservations.
- `keySource.getSigningKey()` returns `{kid, key}`, where `key` is a private Ed25519
  `KeyObject`. `createMountedKeySource({kid, path})` reads the existing read-only
  External Secrets mount and clears its temporary buffer. It neither contacts
  OpenBao nor creates a Kubernetes Secret.
- `maxLifetimeSeconds` is the trusted positive execution lifetime bound; the
  execution contract defines no numerical default. `clock` returns Unix seconds
  and defaults to the system clock.

Only verified authorization supplies claims. Expiry is the minimum of requested
lifetime, configured maximum and attempt deadline. Errors return fixed reason codes
without exception messages. The successful result includes `credential`; rejection
never includes one. Credentials use compact EdDSA JWS with an exact protected header
`{alg: "EdDSA", typ: "JWT", kid}` and only the contracted payload claims.

## Verification boundary

`verify(credential, context, keySet)` verifies the signature before checking claims.
`keySet` is a trusted Map of active key IDs to public Ed25519 KeyObjects. Remove a
key to retire it immediately; unknown and retired keys have no grace period.
Private signing keys are refused by verification.

`context` is exactly the execution contract's trusted context, including scope,
audience, clock, lifetime maximum, attempt deadline/state, pinned grants, full
requested capability and the holder's handle lookup. Only trusted host state may
supply these fields. Request tenant/workspace assertions belong in `guest_scope`;
they are compared to authenticated claims and confer no authority. The caller must
construct the requested full grant from the actual host operation and enforce
object IDs within that grant's scope, as required by the execution contract.

Successful verification returns `{verdict: "accept", reason: null, claims}`. Only
these authenticated claims may authorize an operation. Rejection returns exactly
`{verdict: "reject", reason}`. Claim reasons follow the pinned contract; envelope
reasons include `invalid-signature`, `unknown-or-retired-key`,
`invalid-verification-key` and `malformed-credential`.

The library does not implement handle lifecycle, revocation, replay storage,
renewal or guest credential delivery. Credentials and private keys must stay with
the trusted host; only public keys belong with verification consumers.

## ChangeSet contract pins

The contracts were delivered by #1362, #1333 and #2151/#2157. ADR 0006 remains
labelled Proposed by the pinned execution contract; this implementation does not
alter its status. Merge policy and approvals remain outside this library.

Paths below are relative to the repository root. SHA256 records the exact consumed
contract artifacts and fixtures; no contract is modified by this ChangeSet.

| Path | SHA256 |
| --- | --- |
| `docs/contracts/serverless/execution-credential/execution-credential.v1.claims.schema.json` | `9c98ba16548e724004fbf17c38d3d689fd7183d25b386c83e61b13ff8b31ecf0` |
| `docs/contracts/serverless/execution-credential/fixtures/v1-invalid.json` | `4bbce591cae8bb4ef1f60b2f01dd355de9f8b1fa6422c2d518123273958f5ce7` |
| `docs/contracts/serverless/execution-credential/fixtures/v1-valid.json` | `6fb5e06583fbe3d059571ecac6f77a4a554f604f909b106b731e369d591ef086` |
| `docs/contracts/serverless/capability-grants/capability-grants.v1.schema.json` | `7f93939d0cc4b87d0bb6ef9af145a8b68a060ab918dc96ffc6247086a2b25dd2` |
| `docs/contracts/serverless/capability-grants/capability-grants.v1.1.schema.json` | `dacad8fb7f0a9b21abc44a876b88a746c584bd90a0d823ba19959700789c1539` |
| `docs/contracts/serverless/capability-grants/fixtures/v1-invalid.json` | `4c11f11123c9855a25a18905f644d25dc4beb5e80b4800e7c2700acf785ac83a` |
| `docs/contracts/serverless/capability-grants/fixtures/v1-valid.json` | `c2d0aeedb7e6cf9e40cd0969f92bae311a4232815255a216f765ae5e9f24cab3` |
| `docs/contracts/serverless/capability-grants/fixtures/v1.1-invalid.json` | `e8f0c077d3251aba49070916ac4ff4cca724a63637660b2abdc7a4afbf53b5d1` |
| `docs/contracts/serverless/capability-grants/fixtures/v1.1-valid.json` | `38851b46dd7ee454ab8f46b994634836d31e7a688e0ac00ea4809201ae4b8353` |
| `docs/contracts/platform-service-identity-v2.md` | `eec8000e047e5735c3411c1f11cb90d3c79c82413a13f5de5a42abbb3c2f2e97` |

## Non-production native alpha allowance (#2194)

`createNativeAttemptContext(input, configuration)` in `native-attempt.mjs` has no
production caller. It requires `FUNCTIONS_INSTALLATION_SCOPE=non-production` (the installation
check from #2165/#2184) and `FUNCTIONS_NATIVE_ALPHA=true`; unknown scope
and production refuse before issuance. Configuration and inputs are trusted host
values: the pinned reader snapshot, invoke-authorized `scope` (`tenantId`,
`workspaceId`, `resourceId`), host-selected `pool_profile`, activation/attempt IDs,
ISO attempt `deadline`, attempt number and invocation metadata. Request bodies,
headers and function parameters supply none of these authorities.

Repository inspection found no production source for any of the issuer's three
prerequisites: caller identity, admission authorization, or quota reservation.
This path constructs all three locally and records them in `stand_ins`, outside
claims. #1354 replaces the admission authorization allowance and #1407 replaces
the quota reservation allowance; authenticated platform service identity must
replace the caller stand-in before production use. This is no production,
quota-enforcement or security-qualification claim. It creates no Secrets or
configuration changes. Keys and the verifier key set remain real host dependencies.

The pinned worker contract at `81f533ebdb98f2903c8503990c11e7a3e4723296`,
[`execution-api-v1.md`, Grant versions](../../../../docs/contracts/worker-execution-api/execution-api-v1.md#grant-versions),
validates projection grants at 0.2.0 and credential capabilities at 0.1.0 separately.
The alpha maps storage/storage/prefixes, http/http/hosts, event/events/topics and
workflow/workflows/targets (family/interface/scope field) to capability-grants v1.
Only the interface version changes; every scope and optional grant field is kept.
Projection grants remain unchanged at 0.2.0. A malformed pinned grant or one with
no valid v1 counterpart refuses before key access with
`pinned-grant-without-v1-counterpart`.

For nonempty grants, the issued credential is checked with public `verify` once
per mapped grant, using the mapped set as `pinned_grants` and that grant as
`requested_capability`; every check must accept. Empty sets retain
`verifyNoHostOperation`, which verifies the same signature, keys, issuer, audience,
lifetime, scope, attempt and handle binding while admitting no host operation.
The returned adapter context contains authenticated claims only. The one exception is a
revision whose grants name workspace secrets: the context then also holds `signed_credential`,
which the dispatch sends to the worker as its proof to the secret endpoint. Such a credential is
issued for the audience `falcone-host-capabilities`. It must never be logged. Expiry is capped by the configured issuer maximum and attempt deadline.
