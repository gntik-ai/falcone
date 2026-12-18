import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRevisionRuntimeReader, validateRuntimeProjection } from '../../apps/control-plane/revision-runtime-manifest.mjs';

const record = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/revision-record/fixtures.v2.json', import.meta.url))).valid['wasm-catalog'];
const manifest = {
  manifestVersion: '1', artifactDigest: record.artifact_digest,
  languageProfile: { name: record.profile, version: '1' }, engineVersion: '1', wasiVersion: 'p2',
  interfaceVersion: '0.2.0', imports: [], grants: [],
  budgets: { fuel: 1, memoryBytes: 65536, timeoutMs: 1000, maxHostCalls: 1 },
  effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest: record.artifact_digest },
  sbom: { ref: 'artifact://sbom', digest: record.artifact_digest },
};
const read = stored => createRevisionRuntimeReader({ async query() {
  return { rows: [{ record: stored, runtime_manifest: manifest }] };
} })(record, record.revision_id);

for (const value of [undefined, null, '', 1]) {
  test(`reader refuses invalid function scope ${String(value)} before querying`, async () => {
    let queries = 0;
    const reader = createRevisionRuntimeReader({ async query() { queries++; } });
    await assert.rejects(reader({ ...record, function_id: value }, record.revision_id), { code: 'INVALID_SCOPE' });
    assert.equal(queries, 0);
  });
}

test('reader maps catalog and BYO bases and omits absent bases', async () => {
  const catalog = { kind: 'catalog', id: 'standard@1.2.3', digest: record.artifact_digest };
  const byo = { kind: 'byo', image_digest: record.artifact_digest, signer_identity: 'builder', attestation_ref: 'artifact://attestation' };
  for (const base of [catalog, byo, undefined]) {
    const stored = { ...record, base };
    if (base === undefined) delete stored.base;
    const runtime = await read(stored);
    validateRuntimeProjection(runtime.projection);
    if (base === catalog) assert.deepEqual(runtime.projection.base, { kind: 'catalog', id: 'standard', version: '1.2.3', digest: catalog.digest });
    else if (base === byo) {
      assert.deepEqual(runtime.projection.base, byo);
      runtime.projection.base.signer_identity = 'changed';
      assert.equal(byo.signer_identity, 'builder');
    } else assert.equal(Object.hasOwn(runtime.projection, 'base'), false);
  }
});

for (const base of [null, {}, { ...record.base }, { ...record.base, id: 'standard@1.2.3@extra' },
  { ...record.base, id: 'standard@1.2.3', extra: true }, { ...record.base, id: 'standard@1.2.3', digest: 'bad' },
  { kind: 'byo', image_digest: record.artifact_digest }]) {
  test(`reader refuses unmappable base ${JSON.stringify(base)}`, async () => {
    await assert.rejects(read({ ...record, base }), { code: 'INVALID_RUNTIME_PROJECTION' });
  });
}

test('reader maps absent legacy mode to wasm without changing storage', async () => {
  const legacy = { ...record };
  delete legacy.runtime_mode;
  delete legacy.base;
  const runtime = await read(legacy);
  assert.equal(runtime.projection.runtime_mode, 'wasm');
  assert.equal(runtime.revision.runtime_mode, 'wasm');
  assert.equal(Object.hasOwn(legacy, 'runtime_mode'), false);
});

for (const runtime_mode of ['unknown', '', null]) {
  test(`reader refuses unknown mode ${String(runtime_mode)}`, async () => {
    const stored = { ...record, runtime_mode };
    delete stored.base;
    await assert.rejects(read(stored), { code: 'INVALID_RUNTIME_PROJECTION' });
  });
}
