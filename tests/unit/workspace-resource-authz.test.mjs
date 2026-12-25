import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REALTIME_HANDLERS } from '../../apps/control-plane/realtime-handlers.mjs';
import { selectionHandler } from '../../apps/control-plane/functions-api/backend-selection/index.mjs';
import { canAccessFunctionWorkspace, FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { STORAGE_HANDLERS } from '../../apps/control-plane/storage-handlers.mjs';

const ws = { id: 'ws2', tenant_id: 'tenant-t', environment: 'production' };
const caller = (role, workspaceIds = []) => ({ actorType: 'tenant_member', tenantId: 'tenant-t', roles: [role], workspaceIds });
function context(identity = caller('tenant_viewer')) {
  return { identity, params: { workspaceId: 'ws2' }, body: { workspaceId: 'ws2' }, query: {},
    req: { headers: { 'x-workspace-id': 'ws2' } },
    store: { getWorkspace: async () => ws },
    pool: { query: async () => ({ rows: [] }) } };
}

test('unbound tenant viewer cannot discover production realtime channels', async () => {
  const ctx = context();
  let connections = 0;
  ctx.pool.query = async () => { connections++; return { rows: [] }; };
  const result = await REALTIME_HANDLERS.getWorkspaceRealtime(ctx);
  assert.deepEqual(result, { statusCode: 404, body: { code: 'WORKSPACE_NOT_FOUND', message: 'workspace ws2 not found' } });
  assert.equal(connections, 0);
});

test('development caller cannot list production functions or trigger runtime reads', async () => {
  const ctx = context(caller('tenant_developer', ['ws1']));
  ctx.store.listFnActions = async () => { throw new Error('function registry read after denial'); };
  for (const name of ['fnInventory', 'fnListActions']) {
    const result = await FN_HANDLERS[name](ctx);
    assert.deepEqual(result, { statusCode: 403, body: { code: 'FORBIDDEN', message: 'not authorized for this workspace' } });
  }
});

test('production definition export cannot substitute a development binding', async () => {
  const ctx = context(caller('tenant_developer', ['ws1']));
  ctx.params.resourceId = 'fn_prod';
  const row = { resource_id: 'fn_prod', tenant_id: ws.tenant_id, workspace_id: ws.id };
  ctx.store.getFnAction = async () => row;
  ctx.pool.query = async (sql) => ({ rows: sql.includes('fn_actions') ? [row] : [ws] });
  const result = await FN_HANDLERS.fnDefinitionExport(ctx);
  assert.deepEqual(result, { statusCode: 404, body: { code: 'ACTION_NOT_FOUND', message: 'action fn_prod not found' } });
});

test('an unbound function deployment is hidden before locks or Knative', async () => {
  const ctx = context(caller('tenant_developer'));
  ctx.body.actionName = 'production';
  const result = await FN_HANDLERS.fnDeploy(ctx);
  assert.deepEqual(result, { statusCode: 403, body: { code: 'FORBIDDEN', message: 'not authorized for this workspace' } });
});

test('storage usage denies a development binding before bucket enumeration or S3', async () => {
  const ctx = context(caller('tenant_developer', ['ws1']));
  ctx.pool.query = async (sql) => {
    if (sql.includes('FROM workspaces')) return { rows: [ws] };
    throw new Error('bucket enumeration after denial');
  };
  const result = await STORAGE_HANDLERS.storageWorkspaceUsage(ctx);
  assert.deepEqual(result, { statusCode: 404, body: { code: 'WORKSPACE_NOT_FOUND', message: 'workspace ws2 not found' } });
});

test('bound readers and verified tenant administrators retain realtime and function list shapes', async () => {
  for (const [role, bindings] of [['tenant_viewer', ['ws2']], ['workspace_viewer', ['ws2']], ['tenant_owner', []], ['tenant_admin', []]]) {
    const ctx = context(caller(role, bindings));
    ctx.store.listFnActions = async () => [];
    ctx.knativeRuntime = { status: () => ({ state: 'ready' }), canServeWorkloads: () => true };
    const realtime = await REALTIME_HANDLERS.getWorkspaceRealtime(ctx);
    assert.equal(realtime.statusCode, 200, role);
    assert.equal(realtime.body.workspaceId, 'ws2');
    assert.deepEqual(realtime.body.features, { realtime: false });
    assert.deepEqual(realtime.body.dataSources, []);
    assert.deepEqual(await FN_HANDLERS.fnListActions(ctx), { statusCode: 200, body: { items: [], page: { total: 0 } } });
  }
});

test('a bound production workspace operator can invoke its Function', async () => {
  const ctx = context(caller('workspace_operator', ['ws2']));
  ctx.params.actionId = 'fn_prod';
  ctx.store.getFnAction = async () => ({ resource_id: 'fn_prod', workspace_id: 'ws2', tenant_id: 'tenant-t', ksvc_name: 'fn-prod' });
  let probes = 0, invocations = 0, activations = 0;
  ctx.knativeRuntime = { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true };
  ctx.waitKsvcReady = async () => { probes++; return true; };
  ctx.invokeKnative = async () => { invocations++; return { status: 'success', statusCode: 200, result: { value: 7 }, logs: [], durationMs: 1 }; };
  ctx.store.insertFnActivation = async () => { activations++; };
  const result = await FN_HANDLERS.fnInvoke(ctx);
  assert.equal(result.statusCode, 202);
  assert.equal(result.body.resourceId, 'fn_prod');
  assert.equal(result.body.status, 'completed');
  assert.deepEqual([probes, invocations, activations], [1, 1, 1]);
});

test('foreign and unmapped realtime workspaces are hidden even with matching bindings', async () => {
  for (const record of [null, { id: 'ws2', tenant_id: 'foreign' }, { id: null, tenant_id: 'tenant-t' }]) {
    const ctx = context(caller('tenant_owner', ['ws2']));
    ctx.store.getWorkspace = async () => record;
    ctx.pool.query = async () => { throw new Error('realtime data after denial'); };
    assert.equal((await REALTIME_HANDLERS.getWorkspaceRealtime(ctx)).statusCode, 404);
  }
});

function serviceAccountContext(workspace = ws) {
  const ctx = context({ ...caller('workspace_service_account', [ws.id]), sub: 'service-account', workspaceId: ws.id, trustKind: 'tenant' });
  const action = { resource_id: 'fn_prod', workspace_id: workspace.id, tenant_id: workspace.tenant_id, ksvc_name: 'fn-prod' };
  const activation = { activation_id: 'act_test', resource_id: action.resource_id, result: { value: 7 }, logs: [], status: 'success' };
  ctx.params = { workspaceId: workspace.id, actionId: action.resource_id, activationId: activation.activation_id };
  ctx.env = { FUNCTIONS_NATIVE_ALPHA: 'false' };
  ctx.store = {
    getWorkspace: async () => workspace,
    getFnAction: async () => action,
    listFnActions: async () => [action],
    latestFnActivation: async () => activation,
    getFnActionVersionSummary: async () => ({}),
    getFnActivation: async () => activation,
    listFnActivations: async () => [activation],
    countFnActivations: async () => 1,
  };
  ctx.knativeRuntime = { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true };
  return ctx;
}

test('workspace service account reads, lists, invokes and retrieves activation results and history in its workspace', async () => {
  const ctx = serviceAccountContext();
  assert.equal((await FN_HANDLERS.fnActionDetail(ctx)).body.resourceId, 'fn_prod');
  assert.equal((await FN_HANDLERS.fnInventory(ctx)).body.actions[0].resourceId, 'fn_prod');
  assert.equal((await FN_HANDLERS.fnListActions(ctx)).body.items[0].resourceId, 'fn_prod');
  let invocations = 0, activations = 0;
  ctx.waitKsvcReady = async () => true;
  ctx.invokeKnative = async () => {
    invocations++;
    return { status: 'success', statusCode: 200, result: { value: 7 }, logs: [], durationMs: 1 };
  };
  ctx.store.insertFnActivation = async () => { activations++; };
  assert.equal((await FN_HANDLERS.fnInvoke(ctx)).statusCode, 202);
  assert.deepEqual([invocations, activations], [1, 1]);
  assert.equal((await FN_HANDLERS.fnActivation(ctx)).body.activationId, 'act_test');
  assert.deepEqual((await FN_HANDLERS.fnActivationResult(ctx)).body.result, { value: 7 });
  const history = await FN_HANDLERS.fnActivations(ctx);
  assert.equal(history.statusCode, 200);
  assert.equal(history.body.items[0].activationId, 'act_test');
  assert.equal(history.body.page.total, 1);
});

test('workspace service account cannot access another workspace or tenant Function', async () => {
  for (const workspace of [{ id: 'ws-b', tenant_id: ws.tenant_id }, { id: 'ws-c', tenant_id: 'other-tenant' }]) {
    const ctx = serviceAccountContext(workspace);
    ctx.knativeRuntime.status = () => { throw new Error('runtime read after denial'); };
    for (const handler of ['fnActionDetail', 'fnInvoke', 'fnActivations', 'fnActivation', 'fnActivationResult']) {
      assert.equal((await FN_HANDLERS[handler](ctx)).statusCode, 404, handler);
    }
    for (const handler of ['fnInventory', 'fnListActions']) {
      assert.equal((await FN_HANDLERS[handler](ctx)).statusCode, 403, handler);
    }
  }
});

test('workspace service account cannot create, update, delete or select a Function backend', async () => {
  const ctx = serviceAccountContext();
  ctx.pool.query = async () => { throw new Error('database mutation after denial'); };
  ctx.knativeRuntime.status = () => { throw new Error('runtime read after denial'); };
  ctx.body = { workspaceId: ws.id, actionName: 'hello', source: { inlineCode: 'function main() {}' } };
  assert.equal((await FN_HANDLERS.fnDeploy({ ...ctx, params: {} })).statusCode, 403, 'create');
  assert.equal((await FN_HANDLERS.fnDeploy(ctx)).statusCode, 403, 'update');
  assert.equal((await FN_HANDLERS.fnDelete(ctx)).statusCode, 403, 'delete');
  assert.equal((await selectionHandler({ ...ctx, env: { FUNCTIONS_NATIVE_ALPHA: 'true' },
    req: { method: 'PUT' }, body: { backend: 'native', targetMode: 'wasm', generation: 0 } })).statusCode, 403);
});

test('Function read and invoke role gates agree with the authorization model for workspace service accounts', () => {
  const model = JSON.parse(readFileSync(new URL('../../packages/internal-contracts/src/authorization-model.json', import.meta.url), 'utf8'));
  const role = model.permission_matrix.workspace.find(entry => entry.role === 'workspace_service_account');
  assert.ok(role);
  for (const [mode, action] of [['read', 'function.read'], ['invoke', 'function.invoke']]) {
    assert.ok(role.allowed_actions.includes(action));
    assert.equal(canAccessFunctionWorkspace(caller(role.role, [ws.id]), ws, mode), role.allowed_actions.includes(action), action);
  }
});

test('function workspace denials preserve the uniform documented envelope', async () => {
  for (const record of [null, { id: 'ws2', tenant_id: 'foreign' }, ws]) {
    const ctx = context(caller('tenant_viewer'));
    ctx.store.getWorkspace = async () => record;
    ctx.body.actionName = 'orders';
    for (const handler of ['fnInventory', 'fnListActions', 'fnDeploy']) {
      assert.deepEqual(await FN_HANDLERS[handler](ctx), {
        statusCode: 403, body: { code: 'FORBIDDEN', message: 'not authorized for this workspace' },
      }, handler);
    }
    ctx.params.actionId = 'fn_prod';
    assert.deepEqual(await FN_HANDLERS.fnDeploy(ctx), {
      statusCode: 403, body: { code: 'FORBIDDEN', message: 'not authorized for this workspace' },
    });
  }
});

test('stored flow identity overrides the service caller in activation detail and history', async () => {
  const ctx = serviceAccountContext();
  const flow = { flowId: 'flow-1', runId: 'run-2', operationId: 'step-3', attemptId: 'attempt-4' };
  const stored = { activation_id: 'act_test', resource_id: 'fn_prod', status: 'success', payload: { flow },
    call_metadata: { revisionId: 'revision-1', caller: { kind: 'service_account', id: 'worker' } } };
  ctx.body = { flow: { runId: 'untrusted' }, caller: { kind: 'flow_run' } };
  ctx.store.getFnActivation = async () => stored;
  ctx.store.listFnActivations = async () => [stored];
  for (const activation of [(await FN_HANDLERS.fnActivation(ctx)).body, (await FN_HANDLERS.fnActivations(ctx)).body.items[0]]) {
    assert.deepEqual(activation.caller, { kind: 'flow_run', id: null, ...flow });
    assert.equal(activation.revisionId, 'revision-1');
  }
  delete stored.payload;
  assert.deepEqual((await FN_HANDLERS.fnActivation(ctx)).body.caller, { kind: 'service_account', id: 'worker' });
});
