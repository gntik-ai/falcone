import test from 'node:test';
import assert from 'node:assert/strict';

import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';

const NOW = '2026-08-07T10:00:00.000Z';
const WS = { id: 'ws-a', tenant_id: 'tenant-a', slug: 'app', created_at: NOW };
const ACTION = {
  resource_id: 'fn-a', workspace_id: 'ws-a', tenant_id: 'tenant-a', action_name: 'hello',
  source_code: 'export function main(){}', runtime: 'nodejs:22', entrypoint: 'main',
  parameters: null, memory_mb: 256, timeout_ms: 60000, ksvc_name: 'fn-app-hello-abcd',
  version: 1, lifecycle_status: 'active', created_at: NOW, updated_at: NOW,
};
const IDENTITY = {
  sub: 'developer-a', tenantId: 'tenant-a', workspaceId: 'ws-a', workspaceIds: ['ws-a'], actorType: 'tenant_owner',
  roles: ['workspace_owner'], scopes: [],
};
const UNAVAILABLE = {
  mode: 'managed', state: 'degraded', reason: 'CONTROL_PLANE_NOT_READY',
  owner: 'falcone-managed', version: '1.22.1', compatibility: 'compatible',
  stage: 'serving', lastTransitionAt: NOW,
};
const unavailableRuntime = {
  functionsEnabled: true,
  status: () => UNAVAILABLE,
  canServeWorkloads: () => false,
};

function store(overrides = {}) {
  return {
    getWorkspace: async (_pool, id) => id === 'ws-a' ? WS : null,
    getFnAction: async (_pool, id, tenantId) => (
      id === ACTION.resource_id && (tenantId == null || tenantId === ACTION.tenant_id)
        ? ACTION
        : null
    ),
    listFnActionVersions: async () => [{
      ...ACTION, version_id: 'ver-0', version_number: 0, status: 'historical',
    }],
    getFnActionVersion: async () => ({
      ...ACTION, version_id: 'ver-0', version_number: 0, status: 'historical',
    }),
    getFnActionVersionSummary: async () => ({ activeVersionId: 'ver-1', versionCount: 2, rollbackAvailable: true }),
    latestFnActivation: async () => null,
    ...overrides,
  };
}

function context({
  params = {}, body = {}, runtime = unavailableRuntime, storeOverrides = {}, extra = {},
  identity = IDENTITY,
} = {}) {
  return {
    params, body, query: {}, identity, pool: {}, store: store(storeOverrides),
    knativeRuntime: runtime,
    callerContext: {
      correlationId: 'corr-a', tenantId: identity.tenantId, workspaceId: identity.workspaceId ?? null,
    },
    ...extra,
  };
}

test('function-knative-01: deploy gates before any Knative or registry mutation', async () => {
  let deploys = 0;
  let writes = 0;
  const result = await FN_HANDLERS.fnDeploy(context({
    body: { workspaceId: 'ws-a', actionName: 'hello', source: { inlineCode: 'main' } },
    storeOverrides: { upsertFnAction: async () => { writes += 1; } },
    extra: { deployKnativeService: async () => { deploys += 1; } },
  }));
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, 'KNATIVE_UNAVAILABLE');
  assert.equal(result.body.correlationId, 'corr-a');
  assert.equal(deploys, 0);
  assert.equal(writes, 0);
});

test('function-knative-02: invoke gates before readiness probe, invocation, or activation write', async () => {
  let readinessChecks = 0;
  let activations = 0;
  const result = await FN_HANDLERS.fnInvoke(context({
    params: { actionId: 'fn-a' },
    storeOverrides: { insertFnActivation: async () => { activations += 1; } },
    extra: { waitKsvcReady: async () => { readinessChecks += 1; return true; } },
  }));
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, 'KNATIVE_UNAVAILABLE');
  assert.equal(readinessChecks, 0);
  assert.equal(activations, 0);
});

test('function-knative-03: rollback gates before deployment or version activation', async () => {
  let deploys = 0;
  let activations = 0;
  const result = await FN_HANDLERS.fnRollback(context({
    params: { actionId: 'fn-a' }, body: { versionId: 'ver-0' },
    storeOverrides: { activateFnActionVersion: async () => { activations += 1; } },
    extra: { deployKnativeService: async () => { deploys += 1; } },
  }));
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, 'KNATIVE_UNAVAILABLE');
  assert.equal(deploys, 0);
  assert.equal(activations, 0);
});

test('function-knative-04: intentionally disabled Functions retains 501 precedence', async () => {
  const result = await FN_HANDLERS.fnDeploy(context({
    body: { workspaceId: 'ws-a', actionName: 'hello', source: { inlineCode: 'main' } },
    runtime: { ...unavailableRuntime, functionsEnabled: false },
  }));
  assert.equal(result.statusCode, 501);
  assert.deepEqual(result.body, {
    code: 'FUNCTIONS_DISABLED',
    message: 'Functions capability is disabled.',
    correlationId: 'corr-a',
  });
});

test('function-knative-05: outage delete persists one obligation and returns deletion_pending without Knative mutation', async () => {
  let deletes = 0;
  const obligations = [];
  const result = await FN_HANDLERS.fnDelete(context({
    params: { actionId: 'fn-a' },
    extra: {
      deleteKnativeService: async () => { deletes += 1; },
      runtimeCleanupRepository: {
        deferFunctionDeletion: async (input) => {
          obligations.push(input);
          return { ...input, correlationId: input.correlationId, status: 'pending' };
        },
      },
    },
  }));
  assert.equal(result.statusCode, 202);
  assert.equal(result.body.status, 'deletion_pending');
  assert.equal(result.body.correlationId, 'corr-a');
  assert.equal(deletes, 0);
  assert.equal(obligations.length, 1);
  assert.deepEqual(obligations[0], {
    tenantId: 'tenant-a', workspaceId: 'ws-a', resourceId: 'fn-a',
    runtimeResourceName: 'fn-app-hello-abcd', correlationId: 'corr-a',
  });
});

test('function-knative-06: degraded metadata remains scoped and never reports workload ready', async () => {
  const result = await FN_HANDLERS.fnActionDetail(context({ params: { actionId: 'fn-a' } }));
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.tenantId, 'tenant-a');
  assert.equal(result.body.status, 'unavailable');
  assert.deepEqual(result.body.runtimeDependency, {
    mode: 'managed', state: 'degraded', reason: 'CONTROL_PLANE_NOT_READY', ready: false,
  });
  assert.equal(result.body.provisioning.state, 'unavailable');
  assert.ok(!JSON.stringify(result.body).includes('falcone-managed'));
});

test('function-knative-07: metadata reads preserve trusted tenant-wide and platform-wide access', async () => {
  const authorized = [
    {
      sub: 'tenant-owner-a', tenantId: 'tenant-a', workspaceId: null,
      actorType: 'tenant_owner', roles: ['tenant_owner'], scopes: [],
    },
    {
      sub: 'platform-auditor', tenantId: null, workspaceId: null,
      actorType: 'platform_auditor', roles: ['platform_auditor'], scopes: [], trustKind: 'platform',
    },
    {
      sub: 'platform-superadmin', tenantId: null, workspaceId: null,
      actorType: 'superadmin', roles: ['superadmin'], scopes: [],
      trust: { kind: 'platform', realm: 'in-falcone-platform' },
    },
  ];

  for (const identity of authorized) {
    const result = await FN_HANDLERS.fnActionDetail(context({
      params: { actionId: ACTION.resource_id }, identity,
    }));
    assert.equal(result.statusCode, 200, `${identity.sub} must retain Function metadata access`);
  }
});

test('function-knative-08: copied platform roles, actor-type spoofing, and wrong-workspace readers remain concealed', async () => {
  const denied = [
    {
      sub: 'tenant-platform-role-copy', tenantId: 'tenant-a', workspaceId: null,
      actorType: 'tenant_member', roles: ['platform_auditor'], scopes: [], trustKind: 'tenant',
    },
    {
      sub: 'actor-type-only-spoof', tenantId: null, workspaceId: null,
      actorType: 'superadmin', roles: [], scopes: [], trustKind: 'platform',
    },
    {
      sub: 'wrong-workspace-viewer', tenantId: 'tenant-a', workspaceId: 'ws-b',
      actorType: 'tenant_member', roles: ['workspace_viewer'], scopes: [], trustKind: 'tenant',
    },
  ];

  for (const identity of denied) {
    const result = await FN_HANDLERS.fnActionDetail(context({
      params: { actionId: ACTION.resource_id }, identity,
    }));
    assert.equal(result.statusCode, 404, `${identity.sub} must not discover Function metadata`);
    assert.equal(result.body.code, 'ACTION_NOT_FOUND');
  }
});

const nativePythonEnv = {
  FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
};
const pythonBody = {
  workspaceId: WS.id, actionName: 'hello', source: { inlineCode: 'def handle(params): return params' },
  execution: { runtime: 'python:3.12', entrypoint: 'handle' },
};

for (const update of [false, true]) test(`native Python ${update ? 'update' : 'create'} registers without Knative`, async () => {
  let saved;
  const result = await FN_HANDLERS.fnDeploy(context({
    params: update ? { actionId: ACTION.resource_id } : {}, body: pythonBody,
    runtime: { functionsEnabled: true, status() { assert.fail('Knative status read'); },
      canServeWorkloads() { assert.fail('Knative availability read'); } },
    storeOverrides: {
      getFnAction: async () => ({ ...ACTION, runtime: 'python:3.12', ksvc_name: null }),
      countTenantFunctions: async () => 0,
      upsertFnAction: async (_pool, input) => { saved = input; return { ...ACTION, resource_id: input.resourceId }; },
    },
    extra: { env: nativePythonEnv, functionSecretLockHeld: true,
      deployKnativeService() { assert.fail('Knative deploy called'); } },
  }));
  assert.equal(result.statusCode, 202);
  assert.equal(saved.runtime, 'python:3.12');
  assert.equal(saved.entrypoint, 'handle');
  assert.equal(saved.sourceCode, pythonBody.source.inlineCode);
  assert.equal(saved.ksvcName, null);
  if (update) assert.equal(saved.resourceId, ACTION.resource_id);
});

for (const [configuration, runtime] of [
  [{}, 'python:3.12'],
  [{ ...nativePythonEnv, FUNCTIONS_NATIVE_ALPHA: 'false' }, 'python:3.12'],
  [{ ...nativePythonEnv, FUNCTIONS_INSTALLATION_SCOPE: 'production' }, 'python:3.12'],
  [nativePythonEnv, 'nodejs:22'],
  [nativePythonEnv, 'python:3.11'],
]) test(`registration retains Knative gate for ${runtime} with ${JSON.stringify(configuration)}`, async () => {
  const result = await FN_HANDLERS.fnDeploy(context({
    body: { ...pythonBody, execution: { runtime } },
    extra: { env: configuration, functionSecretLockHeld: true },
  }));
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.code, 'KNATIVE_UNAVAILABLE');
});

test('native Python metadata and unselected invocation do not read Knative status', async () => {
  const row = { ...ACTION, runtime: 'python:3.12', ksvc_name: null };
  const ctx = context({ params: { actionId: ACTION.resource_id, workspaceId: WS.id },
    runtime: { functionsEnabled: true, status() { assert.fail('Knative status read'); },
      canServeWorkloads() { assert.fail('Knative availability read'); } },
    storeOverrides: { getFnAction: async () => row, listFnActions: async () => [row],
      insertFnActivation: async (_db, call) => { assert.equal(call.status, 'refused'); } },
    extra: { env: nativePythonEnv, pool: {
      connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
      query: async () => ({ rows: [] }),
    }, waitKsvcReady() { assert.fail('Knative readiness called'); },
    invokeKnative() { assert.fail('Knative invoke called'); } },
  });
  for (const handler of ['fnInventory', 'fnListActions', 'fnActionDetail']) {
    const result = await FN_HANDLERS[handler](ctx);
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.stringify(result.body).includes('runtimeDependency'), false);
  }
  const result = await FN_HANDLERS.fnInvoke(ctx);
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, 'FUNCTION_NOT_BUILT');
});

test('native Python registration preserves the disabled Functions gate', async () => {
  const result = await FN_HANDLERS.fnDeploy(context({ body: pythonBody,
    runtime: { ...unavailableRuntime, functionsEnabled: false },
    extra: { env: nativePythonEnv, functionSecretLockHeld: true },
  }));
  assert.equal(result.statusCode, 501);
  assert.equal(result.body.code, 'FUNCTIONS_DISABLED');
});

for (const [configuration, runtime] of [[{}, 'python:3.12'], [nativePythonEnv, 'nodejs:22']]) {
  for (const update of [false, true]) test(`Knative deploy is retained for ${runtime}, alpha=${configuration.FUNCTIONS_NATIVE_ALPHA ?? 'off'}, update=${update}`, async () => {
    let deploys = 0;
    const result = await FN_HANDLERS.fnDeploy(context({
      params: update ? { actionId: ACTION.resource_id } : {},
      body: { ...pythonBody, execution: { runtime } },
      runtime: { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true },
      storeOverrides: { countTenantFunctions: async () => 0, upsertFnAction: async () => ACTION },
      extra: { env: configuration, functionSecretLockHeld: true,
        deployKnativeService: async () => { deploys++; } },
    }));
    assert.equal(result.statusCode, 202);
    assert.equal(deploys, 1);
  });
}

test('Python rollback uses the selected Knative backend with native alpha enabled and source builds disabled', async () => {
  const action = { ...ACTION, runtime: 'python:3.12', version: 2 };
  let deployments = 0;
  const result = await FN_HANDLERS.fnRollback(context({
    params: { actionId: ACTION.resource_id }, body: { versionId: 'fnv_old' },
    runtime: { functionsEnabled: true, canServeWorkloads: () => true, status: () => ({ state: 'ready' }) },
    storeOverrides: { getFnAction: async () => action,
      listFnActionVersions: async () => [{ ...action, version_id: 'fnv_current', version_number: 2, status: 'active' }, { ...action, version_id: 'fnv_old', version_number: 1, status: 'retained' }],
      activateFnActionVersion: async () => action },
    extra: { env: nativePythonEnv, functionSecretLockHeld: true,
      pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
      deployKnativeService: async name => { assert.equal(name, ACTION.ksvc_name); deployments++; } },
  }));
  assert.equal(result.statusCode, 202);
  assert.equal(deployments, 1);
});
