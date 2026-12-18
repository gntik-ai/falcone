import test from 'node:test';
import assert from 'node:assert/strict';
import { publishNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs';

function setup(identity = { platformCaller: true, workspaceId: 'workspace', actorId: 'operator' }, owner = 'tenant') {
  const queries = [];
  const publications = [];
  return {
    queries, publications,
    options: {
      args: ['workspace', '0', 'Enable staging', 'flow:1'], token: ' assertion\n',
      env: { FLOWS_NATIVE_ALPHA: 'true' },
      verifier: { verify: async (token, workspace) => { assert.equal(token, 'assertion'); assert.equal(workspace, 'workspace'); return identity; } },
      pool: { query: async (sql, params) => { queries.push({ sql, params }); return { rows: owner ? [{ tenant_id: owner }] : [] }; } },
      backendFactory: () => ({ ensureSchema: async () => {}, cohort: { publish: async value => { publications.push(value); return value; } } }),
    },
  };
}

test('Cohort command resolves a platform operator tenant from the workspace record', async () => {
  const { options, queries } = setup();
  const result = await publishNativeCohort(options);
  assert.equal(result.identity.tenantId, 'tenant');
  assert.equal(result.identity.actorId, 'operator');
  assert.deepEqual(result.entries, [{ flowId: 'flow', version: 1 }]);
  assert.deepEqual(queries[0].params, ['workspace']);
});

test('Cohort command falls back to the workspace ownership record', async () => {
  const state = setup();
  state.options.pool.query = async (sql, params) => {
    assert.deepEqual(params, ['workspace']);
    if (sql.includes('workspace_databases')) return { rows: [] };
    assert.match(sql, /FROM workspaces WHERE id/);
    return { rows: [{ tenant_id: 'workspace-owner' }] };
  };
  assert.equal((await publishNativeCohort(state.options)).identity.tenantId, 'workspace-owner');
});

test('Cohort command rejects unknown owners and invalid workspace bindings before publication', async () => {
  for (const [identity, owner, message] of [
    [{ platformCaller: true, workspaceId: 'workspace' }, undefined, /Workspace not found/],
    [{ platformCaller: true, workspaceId: 'other' }, 'tenant', /binding mismatch/],
    [{ platformCaller: true, workspaceId: 'workspace', invalidWorkspaceBinding: true }, 'tenant', /binding mismatch/],
    [{ platformCaller: true, workspaceId: 'workspace', workspaceIds: ['other'] }, 'tenant', /binding mismatch/],
  ]) {
    const state = setup(identity, owner ?? null);
    await assert.rejects(publishNativeCohort(state.options), message);
    assert.equal(state.publications.length, 0);
  }
});

test('Cohort command preserves verified tenant claims and never derives a non-platform tenant', async () => {
  for (const identity of [{ workspaceId: 'workspace', tenantId: 'verified' }, { workspaceId: 'workspace' }]) {
    const state = setup(identity);
    const result = await publishNativeCohort(state.options);
    assert.equal(result.identity.tenantId, identity.tenantId);
    assert.equal(state.queries.length, 0);
  }
});

test('Cohort command validates arguments without accepting tenant selectors', async () => {
  for (const entry of ['flow', 'flow:NaN', 'flow:0', 'flow:-1', 'flow:1.5', ':1', 'flow:1:2', '--tenant=foreign', 'flow:9007199254740992']) {
    const state = setup();
    state.options.args[3] = entry;
    await assert.rejects(publishNativeCohort(state.options), /expected flowId:publishedVersion/);
    assert.equal(state.publications.length, 0);
  }
  for (const args of [[], ['workspace', 'NaN', 'reason'], ['workspace', '-1', 'reason'], ['workspace', '0', '']]) {
    await assert.rejects(publishNativeCohort({ ...setup().options, args }), /Expected workspaceId/);
  }
  await assert.rejects(publishNativeCohort({ ...setup().options, env: {} }), /FLOWS_NATIVE_ALPHA/);
});
