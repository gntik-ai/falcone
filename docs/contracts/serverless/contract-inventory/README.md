# Legacy Functions inventory v1

This source-defined baseline resolves #2143, a prerequisite of #1340
(MIG-01.t1) under INV-01. It is not staging parity evidence. No production
invocation or live observation was performed. All twelve cases are controlled
handler expectations; observed cases: zero.

Stable consumer entry points are `v1/index.json` and `v1/manifest.json`.
The manifest hashes the index, schema and every request/response fixture using
SHA-256. Consumers must pin the manifest digest before use. Do not silently
rewrite a published baseline; publish a corrected version after consumers pin it.
Rollback before consumers pin it is a revert of this directory.

Falcone source SHA: `4dd608e11657bdb9f6c0eccb19877f161b90c4f2`.
Manifest SHA-256:
`e6513ab854838f4096a19672430b5621288cb77e8bff8e3bc04d919d11599fc8`.

## Coverage and limitations

The runtime listener in `apps/fn-runtime/server.mjs` accepts POST requests and
returns HTTP 200 success/failure envelopes, or HTTP 401 with
`{"error":"Unauthorized invocation"}`. Fixtures preserve those fields and values.
Result coverage includes object, array, string, number, boolean, null and undefined
(normalized to `{}`). Logs cover empty and all four captured console methods.
Execution failures include a thrown error and missing main function. Authorization
credentials are minted in memory during replay and never saved in fixtures.
`authorizationMode` is replay metadata, not an HTTP header or saved credential.
Relevant response headers are checked; transport-generated date and connection
headers are excluded from this offline listener baseline.

This listener has no function lookup or separate 403 authorization envelope.
Invalid JSON falls back to empty parameters rather than returning a validation
error. Missing-function and public-route authentication/validation errors are
outside this pinned runtime route; missing main is not a missing function resource.
The signed authorization verifier denies invalid caller/target credentials with
the same 401 envelope, as covered by `tests/unit/function-invocation-auth.test.mjs`.

The public handler `fnInvoke` in `apps/control-plane/fn-handlers.mjs` instead
returns HTTP 202 with an invocation reference. It does not expose the runtime's
sync envelope. Do not apply these runtime fixtures to that public route.

## Schema reuse and incompatibility

Reuse target #1327 is `../functions-api/openapi.v1.yaml`, version 1.0.0.
It describes the public Functions API, not the runtime POST listener.
Its invocation response is an activation reference; its gateway ErrorResponse
requires fields absent from the runtime's 401 error. A negative test records this
incompatibility instead of silently reshaping runtime responses.

`v1/legacy-response.schema.json` freezes the source-defined runtime envelopes.
It reuses the exact `FunctionActivationResult.properties.result` definition from
schema #1327; tests assert equality. Every fixture validates against this pinned
legacy schema and an exact controlled-handler expectation. The schema preserves
all JSON result types; exact replay catches type changes in each specific case.

## Upstream inventory and consumer verification

The pinned inventory version is **v1**, declared by
[serverless #64](https://github.com/gntik-ai/falcone-serverless/issues/64),
request revision 3 with proposal fingerprint
`sha256:ef5883b7f7da975e6b223feb365da92d6de095e3a199828c91c276455e72c9ba`.
The index records this source-defined version pin. This is a declared contract
version, not a claim of live observation or a serverless deployment SHA.
Serverless #64 excludes Falcone changes and live observation, and excludes raw
Knative APIs and URLs from replacement scope. This baseline inventories the
internal runtime response shape without treating cluster URLs as public contracts.

Before reopening #1340, verify that its fixture requirement accepts these stable
manifest paths and this runtime/public-route distinction. Fixture tests alone do
not prove staging parity; no case is labelled observed.

## Offline verification

`pnpm test:contracts` discovers `inventory.contract.test.mjs`. It checks fixture
completeness, provenance, SHA-256 digests, exact handler replay without sockets,
and mutations of response fields and HTTP status. Index/provenance/digest
mutations are rejected. The replay uses the actual runtime request listener and
QuickJS handler, with the existing ephemeral signing helper.

Validation on 2026-12-17: `pnpm lint`, `pnpm test:unit`,
`pnpm test:adapters`, `pnpm test:contracts`, `pnpm test:e2e:console`,
`pnpm test:e2e:deployment`, `pnpm test:e2e:observability`,
`pnpm test:resilience` and `pnpm test:e2e:workflows` passed.
The final focused inventory suite passed all four tests after the v1 pin and
schema were finalized. `pnpm --dir apps/web-console test` was unavailable because
that retired directory is absent. Existing suite skips remain skips; these runs
provide no additional observed production evidence.
