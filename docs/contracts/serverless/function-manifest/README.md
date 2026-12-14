# Function manifest

`ctr-function-manifest` schema version **v1** uses JSON Schema 2020-12.
The required `schemaVersion` is `"v1"`. A new or changed field requires a new
`schemaVersion`; consumers pin the version they support. All objects are closed.

## Defaults

The following JSON is the complete list of schema defaults, keyed by JSON Pointer:

```json
{
  "/runtime": {},
  "/runtime/mode": "wasm"
}
```

Defaults are annotations: validators must explicitly enable default application.
Applying defaults creates `runtime` and sets `runtime.mode` to `wasm`.
`base` stays absent: the per-mode default alias is resolved and pinned at deploy.
There are no resource, image, grant or explicit base defaults.

## Fields

`runtime.mode` accepts `wasm` or `oci`, matching Functions API v1 `runtimeMode`.
`base` is optional and has exactly two kinds, using the Functions API field names:

- `catalog`: requires `id` (`name@version`) and `digest` (`sha256` with 64 hex digits).
- `byo`: requires `image_digest` (sha256), `signer_identity` and `attestation_ref`.

Only explicit `oci` mode allows a BYO base, `image`, or `resources`.
An image is a nonempty OCI image reference pinned with `@sha256:` and 64 lowercase
hex digits. Tag-only images are rejected. Resources are optional: `cpu` is positive
CPU cores; `memory` is positive integer bytes; `ephemeral_storage` and `tmp_size`
are nonnegative integer bytes. No other resource fields are accepted.

Optional `grants` references `ctr-capability-grants` v1 directly; this manifest
defines no grant families. Consumers must register that schema by its `$id`.

This contract validates declarations only. OCI authorization, image verification,
resource policy, catalog lifecycle and default-alias resolution belong to deploy
validation. Language profiles and environment variables are outside v1.

Compatibility fixtures and tests live in `tests/contracts/function-manifest/`;
`pnpm run test:contracts` runs them through the top-level test entry point.
