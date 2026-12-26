// Issue #2327: a native flow with a MongoDB db.query step is refused at save and publish.
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity } from '../support/workflow-backend.mjs';

const writer = { verified: { ...identity, workspaceIds: [identity.workspaceId] } };
const definition = engine => ({ apiVersion: 'v1.0', name: 'mongo', nodes: [
  { id: 'read', type: 'task', taskType: 'db.query', input: { engine, operation: 'list' } }] });
const base = `/v1/flows/workspaces/${identity.workspaceId}/flows`;
const stored = async (h, flowId) => h.store.getDefinition({ ...identity, flowId });

function assertRefused(response) {
  assert.equal(response.status, 422, JSON.stringify(response.body));
  assert.equal(response.body.code, 'FLOW_VALIDATION_FAILED');
  assert.deepEqual(response.body.errors.map(({ code, nodeId, message }) => [code, nodeId, message]),
    [['NATIVE_MONGO_UNAVAILABLE', 'read', 'MongoDB steps are not available yet']]);
}

for (const [label, options] of [
  ['native-only installation', { temporalAvailable: false, cohort: () => false }],
  ['native cohort member', { temporalAvailable: true, cohort: () => true }],
]) {
  test(`${label}: a mongo step is refused at create, update and publish`, async t => {
    const h = await harness(t, { ...options, verifiedIdentities: writer });
    assertRefused(await h.request('POST', '', { name: 'm', flowId: 'm1', definition: definition('mongo') }, {}, base));
    assert.equal(await stored(h, 'm1') ?? null, null);

    const created = await h.request('POST', '', { name: 'p', flowId: 'p1', definition: definition('postgres') }, {}, base);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const patched = await fetch(`${h.publicUrl}${base}/p1`, { method: 'PATCH',
      headers: { authorization: 'Bearer verified', 'content-type': 'application/json' }, body: JSON.stringify({ definition: definition('mongo') }) });
    assertRefused({ status: patched.status, body: await patched.json() });
    assert.equal((await stored(h, 'p1')).definition.nodes[0].input.engine, 'postgres');
    assert.equal((await h.request('POST', '', {}, {}, `${base}/p1/versions`)).status, 201);

    // A draft stored before this check is refused when it is validated or published.
    await h.store.createDefinition({ ...identity, flowId: 'old', name: 'old', definition: definition('mongo'), dslApiVersion: 'v1.0' });
    assertRefused(await h.request('POST', '', {}, {}, `${base}/old/validate`));
    assertRefused(await h.request('POST', '', {}, {}, `${base}/old/versions`));
    assert.deepEqual(await h.store.listVersions({ ...identity, flowId: 'old' }), []);
  });
}

test('a Temporal flow still saves and publishes a mongo step', async t => {
  const h = await harness(t, { temporalAvailable: true, cohort: () => false, verifiedIdentities: writer });
  const created = await h.request('POST', '', { name: 't', flowId: 't1', definition: definition('mongo') }, {}, base);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const published = await h.request('POST', '', {}, {}, `${base}/t1/versions`);
  assert.equal(published.status, 201, JSON.stringify(published.body));
});
