import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures, inputs, memoryRevisions } from './support.mjs';
const original = fixtures.valid['oci-byo'];
const digest = `sha256:${'b'.repeat(64)}`;
for (const [field, value] of Object.entries({
  code_digest: digest, artifact_digest: digest, profile: 'other', engine_version: '2',
  wasi_version: 'p3', interface_version: '2', effective_config: { timeout_ms: 2000 },
  runtime_mode: 'wasm', base: { kind: 'catalog', id: 'other@1.0.0', digest },
  function_image_digest: digest,
})) {
  test(`deploy changing only ${field} creates a new immutable revision`, async () => {
    const api = memoryRevisions();
    const first = await api.deploy(original, inputs(original));
    const next = await api.deploy(original, { ...inputs(first), [field]: value });
    assert.notEqual(next.revision_id, first.revision_id);
    assert.deepEqual(next[field], value);
    assert.deepEqual(await api.get(original, first.revision_id), first);
    assert.deepEqual(await api.get(original, next.revision_id), next);
  });
}
test('all field updates and caller mutations leave stored revisions unchanged', async () => {
  const api = memoryRevisions();
  const input = inputs(original);
  const pending = api.deploy(original, input);
  input.base.signer_identity = 'mutated';
  const record = await pending;
  const before = structuredClone(record);
  for (const field of Object.keys(record)) {
    await assert.rejects(api.update(original, record.revision_id, { [field]: null }), { code: 'IMMUTABLE_REVISION' });
    assert.deepEqual(await api.get(original, record.revision_id), before);
  }
  record.base.kind = 'mutated';
  const read = await api.get(original, before.revision_id);
  read.effective_config.timeout_ms = 9;
  assert.deepEqual(await api.get(original, before.revision_id), before);
  await assert.rejects(api.deploy(original, before), { code: 'IMMUTABLE_REVISION' });
  assert.equal(await api.get({ ...original, tenant_id: 'other' }, before.revision_id), null);
});
test('identical and concurrent deploys each allocate their own revision ID', async () => {
  const api = memoryRevisions();
  const records = await Promise.all(Array.from({ length: 10 }, () => api.deploy(original, inputs(original))));
  assert.equal(new Set(records.map(record => record.revision_id)).size, records.length);
  for (const record of records) assert.deepEqual(await api.get(original, record.revision_id), record);
});
