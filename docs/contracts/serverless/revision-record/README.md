# Revision record

`ctr-revision-record` **v1** uses JSON Schema 2020-12, published as
`revision-record.v1.schema.json`. Consumers pin this version by its schema URI.

A record contains exactly five required fields:

| Field | Value |
| --- | --- |
| `revision_id` | Nonempty revision identifier |
| `function_id` | Nonempty function identifier |
| `tenant_id` | Nonempty tenant scope identifier |
| `workspace_id` | Nonempty workspace scope identifier |
| `runtime_mode` | `wasm` or `oci` |

Additional fields are rejected. There are no defaults. The version belongs to
this schema, with no version field in the record.

The `fixtures/` directory contains valid wasm and OCI records and malformed
records missing `revision_id`, missing `runtime_mode`, or using an unknown mode.
`tests/contracts/revision-record.contract.test.mjs` validates these fixtures with
`pnpm run test:contracts`.

This contract describes records only. Admission and dispatch behavior belong to
consumers of the contract.
