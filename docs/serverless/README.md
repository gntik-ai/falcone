# Falcone contract inventory 1.0.0

The consumer path is `docs/serverless/contract-inventory.json`. Its top-level
`contracts` array preserves the fields consumed by #1326. Only `protocol=mcp`
and `status=observed` denotes deployed MCP. This publication has three
source-defined records and zero observed records. Offline tests prove no live parity.

## Pins and verification

`contract-inventory.manifest.json` hashes the inventory, schema, independent claim
ledger and saved preflight. SHA-256 covers exact file bytes, including newlines.
Each resolved claim records a source SHA, repository path, source location and
SHA-256 of that source file. Validation checks current checkout bytes against these frozen digests, including
in shallow checkouts. Source SHAs allow reproduction from the named Git revision. `contract-inventory.provenance.json` freezes the accepted claims;
changing only an inventory status and recomputing its digest cannot promote it
to observed evidence.

Run `node scripts/validate-contract-inventory.mjs` for offline verification and
consumer preflight. `pnpm test:contracts` checks the publication manifest and
negative controls. Root discovery requires the published contract suite, and
`tests/unit/serverless-test-discovery.test.mjs` asserts its execution.

The upstream pin is serverless #64 inventory v1, request revision 3, fingerprint
`sha256:ef5883b7f7da975e6b223feb365da92d6de095e3a199828c91c276455e72c9ba`.
This pin is inherited from #2143's frozen index; no unpinned upstream material
was imported. It is not a serverless deployment SHA. Per-claim Falcone SHAs
identify the exact source bytes imported here.

## Evidence coverage and consumers

`contract-inventory.preflight.json` records the exact inventory digest, evidence
coverage and consumer results. #1326 can resume its inventory-only work with
none-found deployed MCP. #1338 remains blocked on all 16 explicitly named wire
fields: URL paths and unknown-path response; authentication phase, code and
frames; ordering scope, duplicates and individual delivery; backpressure mechanism
and bound; reconnect credentials, bound and replay; draining handshake, close
and bound. HTTP session negotiation and SSE do not establish these semantics.

Issues #1328 and #1366 remain blocked on owner-published tenant/workspace function
identities, versions and dependency bytes. The empty `functions` array means
unresolved enumeration, not no deployed functions. `function_reference_format`
records the required scope/version fields and fixed dependency paths; it is not
a fabricated tenant inventory or a migration verdict. No automatic mode selection
or qualification is implied. Other qualification/OCI predecessors remain separate.

Functions envelope consumers reuse these exact #2143 paths:

- `docs/contracts/serverless/contract-inventory/v1/index.json`
- `docs/contracts/serverless/contract-inventory/v1/manifest.json`

The validator verifies every file in that existing manifest. No fixtures are copied.
Its README documents runtime/public API differences and source-defined replay.

## Publication and rollback

Merge the inventory and offline tests before consumer work. Consumers must pin
the inventory digest from the publication manifest and use the exact paths above.
Before consumers pin, rollback is a revert of these additive files and discovery
registration. After pinning, publish a corrected version and explicit new digest;
never silently rewrite frozen evidence. No live discovery, credentials or other
repository changes are part of this publication.
