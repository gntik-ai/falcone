# ctr-base-catalog v1

This contract defines one global platform catalog. A project is a Falcone
workspace. `entry.v1.schema.json` is the entry wire schema; `operations.v1.json`
is the exhaustive v1 operation surface. Breaking changes require a new major
contract version. These artifacts specify behavior for later consumers; they do
not install handlers, persistence or runtime authorization.

## Entry model

An entry requires `kind` (`wasm-profile` or `oci-base`), nonempty `name` and
`version`, `digest`, `source`, `verification`, `status` and `visibility`.
`source` is the artifact source reference, which may contain a tag for traceability.
`digest` is always the mandatory artifact pin: `sha256:` followed by 64 hex digits.
A source tag never substitutes for the pin. BYO bases are not catalog entries.
`verification` is a required record whose optional `signature` and `provenance`
results are `passed`, `failed` or `not_checked`; omission makes no verification
claim. This contract does not perform verification.

`status` is `draft`, `enabled`, `deprecated`, `retired` or `disabled`.
Optional `window_end` is a UTC timestamp (seconds, Z suffix) or null;
optional `replacement` is a `{name, version}` reference or null.
Optional `default_aliases` contains `{mode, language}` selectors, with mode
`wasm` or `oci`. Each selector identifies a catalog default for that execution
mode and language. Omission means no aliases. Aliases are mutable pointers, not
artifact identities. Each selector resolves to at most one entry in the catalog;
its target remains subject to visibility filtering.

## Publication and immutability

The identity is the exact pair `(name, version)`, across both kinds. Publication
means first exposure outside draft. A published identity is permanently bound to
one digest (hex comparisons are case insensitive). Repeated records with the same
identity and digest are accepted; a different digest is an immutability violation.
Kind, name, version and source are immutable after publication. Verification
records, status, window, replacement, visibility and aliases may be updated by
superadmin. A delete-style operation may remove availability but must retain the
published identity-to-digest reservation: deleting and recreating cannot rebind it.
The conformance set check assumes published records, including historical
reservations. Lifecycle transitions, eligibility, enabled-only alias targets and
the 90-day window are deferred to CAT-04.

## Authorization and visibility

Only the platform `superadmin` persona may invoke any mutation, including create,
update, delete and alias changes. Tenant administrators are tenant personas, not
platform superadmins. Operation authorization must precede mutation; tenant input
cannot grant itself a persona. The machine-readable operations declare this rule.

`visibility: {}` means global: an absent `allowlist` permits every tenant and
workspace. A present allowlist is a union of grants. `{tenant_id}` grants every
workspace of that tenant; `{tenant_id, workspace_id}` grants only that pair.
An empty allowlist grants nobody. A workspace without a tenant is invalid.
Reads use authenticated tenant and workspace identity, never request-selected
identity. Superadmin mutations do not implicitly bypass read filtering.

Get and alias resolution return exactly HTTP 404 with body
`{"code":"BASE_CATALOG_NOT_FOUND"}` for both absent and invisible entries.
List omits invisible entries before pagination and counts. Alias resolution
must filter its target and must not expose a hidden target's metadata.
No read response may disclose hidden identities, digests or visibility grants.

## Conformance

`fixtures.json` includes both entry kinds, missing required fields, invalid enums
and pins, visibility grants, conflicting published sets, a forbidden mutation
and indistinguishable absent/invisible responses. The suite under
`services/functions-api/test/contracts/base-catalog/` is imported by the root
contract runner. Run `pnpm test:contracts` and `pnpm lint`.
Audit events, artifact intake, lifecycle enforcement and runtime implementation
are outside this v1 contract task.
