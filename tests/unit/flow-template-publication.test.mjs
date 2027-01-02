import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity } from '../support/workflow-backend.mjs';

const writer = { verified: { ...identity, workspaceIds: [identity.workspaceId] } };
const base = `/v1/flows/workspaces/${identity.workspaceId}/flows`;
for (const nativeFlow of [true, false]) {
  test(`${nativeFlow ? 'Native' : 'Temporal'} validation and publication use their engine's template rules`, async t => {
    const h = await harness(t, { temporalAvailable: true, cohort: () => nativeFlow, verifiedIdentities: writer });
    const cases = [
      ['ask', { type: 'task', taskType: 'db.query', input: { value: '${nodes.ask.output.content}' } }, null],
      ['as', { type: 'task', taskType: 'db.query', input: { value: '${nodes.as.output.content}' } }, nativeFlow ? 'FLW-E005' : null],
      ['summary', { type: 'task', taskType: 'db.query', input: { value: '${nodes.summary.output.content}' } }, null],
      ['shell', { type: 'task', taskType: 'db.query', input: { body: 'echo ${VAR:-x}' } }, nativeFlow ? 'FLW-E005' : null],
      ['unclosed', { type: 'task', taskType: 'db.query', input: { text: 'cost ${ 5' } }, nativeFlow ? 'FLW-E005' : null],
      ['wait', { type: 'wait', duration: '${input.delay}' }, nativeFlow ? null : 'FLW-E008'],
    ];
    for (const [flowId, node, expectedCode] of cases) {
      const definition = { apiVersion: 'v1.0', name: flowId, nodes: [{ id: 'save', ...node }] };
      const saved = await h.request('POST', '', { flowId, name: flowId, definition }, {}, base);
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const read = await h.request('GET', '', {}, {}, `${base}/${flowId}`);
      assert.equal(read.body.nativeFlow, nativeFlow);
      for (const suffix of ['validate', 'versions']) {
        const result = await h.request('POST', '', {}, {}, `${base}/${flowId}/${suffix}`);
        assert.equal(result.status, expectedCode ? 422 : suffix === 'versions' ? 201 : 200, JSON.stringify(result.body));
        if (expectedCode) assert.ok(result.body.errors.some(({ code, nodeId }) => code === expectedCode && nodeId === 'save'));
      }
    }
  });
}
