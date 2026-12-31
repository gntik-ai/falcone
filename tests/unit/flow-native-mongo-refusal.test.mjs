// Installations without a document database refuse native MongoDB steps.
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
    [['NATIVE_MONGO_UNAVAILABLE', 'read', 'This installation has no document database']]);
}

for (const [label, options] of [
  ['native-only installation', { temporalAvailable: false, cohort: () => false }],
  ['native cohort member', { temporalAvailable: true, cohort: () => true }],
]) {
  test(`${label}: a mongo step is refused at create, update and publish`, async t => {
    const saved = { MONGO_URI: process.env.MONGO_URI, MONGO_HOST: process.env.MONGO_HOST };
    delete process.env.MONGO_URI; delete process.env.MONGO_HOST;
    t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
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

test('a configured native installation publishes all six document operations and expressions in data fields', async t => {
  const previous = process.env.MONGO_HOST;
  process.env.MONGO_HOST = 'configured';
  t.after(() => { if (previous === undefined) delete process.env.MONGO_HOST; else process.env.MONGO_HOST = previous; });
  const h = await harness(t, { temporalAvailable: false, verifiedIdentities: writer });
  for (const operation of ['list', 'get', 'insert', 'update', 'replace', 'delete']) {
    const flowId = `mongo-${operation}`;
    const document = definition('mongo');
    Object.assign(document.nodes[0].input, { operation, databaseName: 'documents', collectionName: 'records',
      filter: { value: '${input.value}' }, payload: { document: { value: '${input.value}' } } });
    assert.equal((await h.request('POST', '', { name: flowId, flowId, definition: document }, {}, base)).status, 201);
    assert.equal((await h.request('POST', '', {}, {}, `${base}/${flowId}/versions`)).status, 201);
  }
  for (const operation of ['aggregate', 'bulk_write', 'transaction', 'change_stream', '${input.operation}', undefined]) {
    const document = definition('mongo'); document.nodes[0].input.operation = operation;
    const refused = await h.request('POST', '', { name: 'unsupported', definition: document }, {}, base);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.errors[0].code, 'UNSUPPORTED_OPERATION');
    assert.equal(refused.body.errors[0].nodeId, 'read');
  }
});
