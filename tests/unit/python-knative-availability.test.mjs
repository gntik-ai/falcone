import assert from 'node:assert/strict';
import test from 'node:test';
import { readKnativeAvailability } from '../../scripts/lib/python-knative-availability.mjs';
import { migratePythonWorkspace } from '../../scripts/lib/migrate-python-workspace.mjs';

for (const mode of ['disabled', 'managed', 'external']) {
  test(`runtime status explicitly declares ${mode} installation`, async () => {
    assert.equal(await readKnativeAvailability({}, async () => ({ mode, state: 'unavailable' })), mode !== 'disabled');
  });
}
test('missing or broken runtime statements never imply absence', async () => {
  for (const runtime of [async () => ({}), async () => { throw new Error('HTTP_404'); }, async () => { throw new Error('timeout'); }]) {
    await assert.rejects(readKnativeAvailability({}, runtime));
  }
  await assert.rejects(readKnativeAvailability({ FUNCTIONS_KNATIVE_AVAILABLE: 'invalid' }, async () => ({ mode: 'disabled' })));
});
test('explicit settings do not need a runtime request', async () => {
  for (const setting of ['true', 'false']) {
    assert.equal(await readKnativeAvailability({ FUNCTIONS_KNATIVE_AVAILABLE: setting }, () => assert.fail('Unexpected request')), setting === 'true');
  }
});
test('move-back reads deployed runtime status and verifies selection without invocation', async () => {
  let selected = { backend: 'native', generation: 1 };
  const report = await migratePythonWorkspace({ tenantId: 'tenant', workspaceId: 'workspace', mode: 'move-back', idle: true }, {
    runtimeStatus: async () => ({ mode: 'disabled' }),
    list: async () => [{ resource_id: 'json-transform', runtime: 'python:3.12' }],
    selection: async () => selected,
    busy: async () => false,
    select: async () => (selected = { backend: 'knative', generation: 2 }),
    invoke: () => assert.fail('No Knative invocation is allowed'),
  }, { env: { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true' } });
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.functions[0].result, 'verified');
  assert.equal(report.functions[0].verification, 'selection-only');
});
test('move-back refuses missing runtime statement before mutation', async () => {
  const report = await migratePythonWorkspace({ tenantId: 'tenant', workspaceId: 'workspace', mode: 'move-back', idle: true }, {
    runtimeStatus: async () => { throw new Error('HTTP_404'); },
    list: () => assert.fail('No functions should be accessed'),
  }, { env: { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true' } });
  assert.deepEqual(report.diagnostics, ['KNATIVE_AVAILABILITY_STATEMENT_REQUIRED']);
});
