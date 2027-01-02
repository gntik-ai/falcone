import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createFlowExecutor, createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createNativeWorkflowBackend, createWorkflowBackend } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';

for (const terminalOutcome of ['cancelled', 'succeeded']) {
  test(`deleting a published flow keeps an active native run and allows deletion after native outcome ${terminalOutcome}`, async t => {
    const identity = { tenantId: 'tenant-a', workspaceId: 'workspace-beta', actorId: 'admin', roles: ['workspace_admin'] };
    const flowId = 'wait-40-seconds';
    const runId = randomUUID();
    const compiledPlanHash = `sha256:${'a'.repeat(64)}`;
    const store = createFlowStore();
    const executor = createFlowExecutor({ store, logger: { error() {} } });
    t.after(() => executor.close());
    let started = false;
    let terminal = false;
    // Replace the engine transport entirely: no sockets, external services or real wait are needed.
    const native = createNativeWorkflowBackend({
      baseUrl: 'http://127.0.0.1', issuer: 'test', audience: 'engine', caller: 'falcone', keyId: 'test',
      privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, options) => {
        const reply = body => new Response(JSON.stringify(body), { status: 200 });
        if (url.pathname === '/definitions' && options.method === 'POST') {
          return reply({ flowRef: flowId, compiledPlanHash });
        }
        if (url.pathname === '/runs' && options.method === 'POST') {
          started = true;
          return reply({ runId, acceptance: 'accepted' });
        }
        if (url.pathname === '/runs' && options.method === 'GET') {
          return reply({ runs: started ? [{ runId, executionStatus: terminal ? 'terminal' : 'waiting', terminalOutcome: terminal ? terminalOutcome : 'none' }] : [] });
        }
        throw new Error(`Unexpected engine request: ${options.method} ${url.pathname}`);
      },
    });
    const workflowBackend = createWorkflowBackend({ nativeAlpha: true, temporalAvailable: false, native });
    const execute = (operation, extra = {}) => executor.executeFlows({ operation, identity, flowId, ...extra }, { workflowBackend });

    await execute('create_definition', { body: { name: flowId, definition: {
      apiVersion: 'v1.0', name: flowId, nodes: [{ id: 'wait', type: 'wait', duration: 'PT40S' }],
    } } });
    await execute('publish_version');
    const run = await execute('start_execution');
    assert.equal(run.status, 'Running');
    assert.equal(started, true);
    const history = await execute('list_executions');
    assert.equal(history.items.find(item => item.executionId === run.executionId)?.status, 'Running');

    // delete_definition is the operation behind DELETE /v1/flows/workspaces/{workspace}/flows/{flow}.
    let deletion;
    try {
      deletion = { status: 200, body: await execute('delete_definition') };
    } catch (error) {
      deletion = { status: error.statusCode, code: error.code };
    }
    assert.deepEqual(deletion, { status: 409, code: 'FLOW_HAS_ACTIVE_EXECUTIONS' },
      'Deleting a flow while its native wait run is Running must return 409 FLOW_HAS_ACTIVE_EXECUTIONS');
    assert.ok(await store.getDefinition({ ...identity, flowId }), 'The flow must remain while its native run is active');

    terminal = true;
    assert.deepEqual(await execute('delete_definition'), { removed: true });
    assert.equal(await store.getDefinition({ ...identity, flowId }), null);
  });
}

test('active execution checks scan 2000 finished runs in at most ten engine requests', async () => {
  const identity = { tenantId: 'tenant-a', workspaceId: 'workspace-beta', actorId: 'admin' };
  const flowId = 'historical-flow';
  const rows = Array.from({ length: 2000 }, (_, index) => ({
    executionId: `execution-${index}`, runId: `run-${index}`, ...identity, flowId, version: 1,
    flowRef: `published-${index % 2}`,
  }));
  const history = rows.map(row => ({ runId: row.runId, executionStatus: 'terminal', terminalOutcome: 'succeeded' }));
  let requests = 0;
  const native = createNativeWorkflowBackend({
    baseUrl: 'http://127.0.0.1', issuer: 'test', audience: 'engine', caller: 'falcone', keyId: 'test',
    privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    runStore: new Map(rows.map(row => [row.executionId, row])),
    fetchImpl: async url => {
      assert.equal(url.pathname, '/runs');
      assert.ok(++requests <= 10, 'Finished history must be read in batches of 200');
      const limit = Number(url.searchParams.get('limit'));
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const next = offset + limit;
      return new Response(JSON.stringify({ runs: history.slice(offset, next),
        ...(next < history.length ? { nextCursor: String(next) } : {}),
      }), { status: 200 });
    },
  });
  const backend = createWorkflowBackend({ native, locator: { list: async () => rows } });
  assert.equal(await backend.hasActiveExecutions({ identity, flowId }), false);
  assert.equal(requests, 10);
});
