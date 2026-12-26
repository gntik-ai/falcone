import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, identity, runId } from '../support/workflow-backend.mjs';

// Issue #2322, point 1: the engine and the native translation accept onTimeout on an approval step,
// but the flow DSL schema refused it on save (400 FLW-E000).
test('a definition with an approval step with onTimeout "reject" is saved, published and compiled for the native engine', async t => {
  // The report's caller: a tenant administrator.
  const h = await harness(t, { temporalAvailable: false, verifiedIdentities: { verified: { ...identity, roles: ['tenant_admin'] } } });
  h.respond(call => call.path === '/definitions'
    ? { status: 201, body: { flowRef: 'beta-approval-check', compiledPlanHash: `sha256:${'b'.repeat(64)}` } }
    : { status: 201, body: { runId, acceptance: 'accepted' } });
  const step = (id, next) => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} }, ...(next ? { next } : {}) });
  const approval = { id: 'review', type: 'approval', timeout: 'PT1H', onTimeout: 'reject', next: 'publish' };
  const definition = { apiVersion: 'v1.0', name: 'beta-approval-check', nodes: [step('prepare', 'notify'), step('notify', 'review'), approval, step('publish')] };
  const flows = '/v1/flows/workspaces/workspace-a/flows';
  const flow = `${flows}/beta-approval-check`;

  const saved = await h.request('POST', '', { flowId: 'beta-approval-check', name: 'beta-approval-check', definition }, {}, flows);
  assert.equal(saved.status, 201, `save was refused: ${JSON.stringify(saved.body)}`);

  const published = await h.request('POST', '', {}, {}, `${flow}/versions`);
  assert.equal(published.status, 201, `publish was refused: ${JSON.stringify(published.body)}`);

  const started = await h.request('POST', '', {}, {}, `${flow}/executions`);
  assert.equal(started.status, 201, `start was refused: ${JSON.stringify(started.body)}`);
  const compiled = h.calls.find(call => call.path === '/definitions');
  assert.ok(compiled, 'the published definition was not sent to the native engine');
  assert.deepEqual(compiled.body.definition.graph.nodes.find(node => node.id === 'review'), approval);
});
