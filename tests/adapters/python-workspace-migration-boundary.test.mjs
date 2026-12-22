import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { forwardMigration } from '../../apps/control-plane/governance-schema.mjs';
import { selectionHandler } from '../../apps/control-plane/functions-api/backend-selection/index.mjs';
import { deployPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';
import { createMigrationAdapters, migrationEndpoint } from '../../scripts/lib/python-workspace-migration-adapters.mjs';
import { migratePythonWorkspace } from '../../scripts/lib/migrate-python-workspace.mjs';
import { fixture, memoryObjects, readSigningKey, source, clock, env as baseEnv } from '../support/python-component.mjs';

test('migration endpoints refuse plaintext, embedded credentials and query parameters', () => {
  for (const url of ['http://example.com', 'https://user:password@example.com', 'https://example.com?token=secret']) {
    assert.throws(() => migrationEndpoint(url));
  }
});
test('real storage and selection adapters migrate Python revisions using public HTTP doubles', {
  skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable',
}, async () => {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL }); await admin.connect();
  const schema = `workspace_migration_${randomUUID().replaceAll('-', '')}`;
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema},public` });
    for (const name of ['126-revision-route-storage', '127-revision-runtime-manifest']) {
      await pool.query(forwardMigration(readFileSync(`packages/provisioning-orchestrator/src/migrations/${name}.sql`, 'utf8')));
    }
    await pool.query('CREATE TABLE fn_actions (tenant_id text,workspace_id text,resource_id text PRIMARY KEY,source_code text,runtime text,entrypoint text)');
    await pool.query('CREATE TABLE fn_activations (tenant_id text,workspace_id text,resource_id text,activation_id text,status text,backend text,finished_at timestamptz)');
    await pool.query(readFileSync('apps/control-plane/migrations/003-function-backend-selection.sql', 'utf8'));
    for (const id of ['one', 'two', 'socket', 'missing']) {
      await pool.query('INSERT INTO fn_actions VALUES ($1,$2,$3,$4,$5,$6)', ['tenant', 'workspace', id,
        id === 'socket' ? 'import socket\n' + source : source, 'python:3.14', 'handle']);
    }
    const env = { ...baseEnv, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'one,two,socket,missing',
      FUNCTIONS_MIGRATION_API_URL: 'https://api.example.test', NATIVE_WORKER_READINESS_URL: 'http://worker.example.test/ready' };
    const objects = memoryObjects(); const owner = readPythonOwnerImport();
    for (const id of ['one', 'two']) {
      const input = fixture();
      input.build.ownerCommit = owner.provenance.commit; input.build.recipeCommit = owner.allowance.compiler.recipeCommit;
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        await deployPythonComponent(db, { tenant_id: 'tenant', workspace_id: 'workspace', function_id: id }, input,
          { env, clock, objects, readSigningKey });
        await db.query('COMMIT');
      } finally { db.release(); }
    }
    const identity = { trustKind: 'platform', roles: ['platform_operator'], tenantId: 'tenant', workspaceId: 'workspace', sub: 'operator' };
    const requests = [];
    const fetchImpl = async (url, init) => {
      if (url.pathname === '/v1/platform/runtime/knative') return Response.json({ mode: 'managed', state: 'ready' });
      assert.equal(init.redirect, 'error'); requests.push([url.pathname, init.method ?? 'GET']);
      if (url.hostname === 'worker.example.test') return new Response('', { status: 200 });
      assert.equal(init.headers.authorization, 'Bearer runtime-test-only');
      const id = decodeURIComponent(url.pathname.split('/')[4]);
      if (url.pathname.endsWith('/backend-selection')) {
        const result = await selectionHandler({ pool, env, identity, params: { actionId: id }, req: { method: init.method }, body: init.body && JSON.parse(init.body) });
        return Response.json(result.body, { status: result.statusCode });
      }
      assert.ok(url.pathname.endsWith('/invocations'));
      assert.deepEqual(JSON.parse(init.body), { items: [{ name: 'a', qty: 2 }] });
      const backend = (await pool.query('SELECT backend FROM function_backend_selections WHERE resource_id=$1', [id])).rows[0].backend;
      const activation = `act_${randomUUID()}`;
      await pool.query("INSERT INTO fn_activations VALUES ('tenant','workspace',$1,$2,'success',$3,NOW())", [id, activation, backend]);
      return Response.json({ invocationId: activation, status: 'completed' }, { status: 202 });
    };
    const adapters = createMigrationAdapters({ pool, token: 'runtime-test-only', env, fetchImpl, objects });
    const run = (options = {}) => migratePythonWorkspace({ tenantId: 'tenant', workspaceId: 'workspace', idle: true, verificationInput: { items: [{ name: 'a', qty: 2 }] }, ...options }, adapters, { env, clock });
    const dry = await run({ dryRun: true });
    assert.equal(dry.functions.filter(fn => fn.result === 'planned').length, 2, JSON.stringify(dry));
    assert.equal((await pool.query('SELECT * FROM function_backend_selections')).rows.length, 0);
    const moved = await run();
    assert.deepEqual(moved.diagnostics, []);
    assert.equal(moved.functions.filter(fn => fn.result === 'verified').length, 2);
    assert.equal(requests.filter(([path, method]) => path.endsWith('/invocations') && method === 'POST').length, 2);
    assert.equal((await run()).functions.filter(fn => fn.result === 'unchanged').length, 2);
    env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = '';
    assert.equal((await run({ mode: 'move-back' })).functions.filter(fn => fn.result === 'verified' && fn.generation === 2).length, 2);
    env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = 'one,two';
    await pool.query("UPDATE fn_actions SET source_code=source_code || '# changed' WHERE resource_id='one'");
    const stale = await run({ dryRun: true });
    assert.deepEqual(stale.functions.find(fn => fn.functionId === 'one').diagnostics, ['STALE_SOURCE_DIGEST']);
    const ready = adapters.ready;
    adapters.ready = async (...args) => {
      await pool.query("UPDATE fn_actions SET source_code=source_code || '# racing change' WHERE resource_id='two'");
      return ready(...args);
    };
    const raced = await run();
    assert.deepEqual(raced.functions.find(fn => fn.functionId === 'two').diagnostics, ['STALE_SOURCE_DIGEST']);
    assert.equal(raced.functions.find(fn => fn.functionId === 'two').afterBackend, 'knative');
    adapters.ready = ready;
    await pool.query("UPDATE fn_actions SET source_code=$1 WHERE resource_id='two'", [source]);
    // Corruption of evidence is installation-wide and prevents even the other valid move.
    for (const key of objects.entries.keys()) if (!key.endsWith('.wasm') && !key.endsWith('.signature.json')) objects.entries.set(key, Buffer.from('{}'));
    const refused = await run();
    assert.ok(refused.diagnostics.includes('COMPONENT_EVIDENCE_INVALID'));
    assert.equal((await pool.query("SELECT * FROM function_backend_selections WHERE backend='native'")).rows.length, 0);
    assert.equal(JSON.stringify({ moved, refused }).includes('runtime-test-only'), false);
  } finally { await pool?.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
});

test('Python proof refuses an unexpected starting selection before migration or invocation', {
  skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable',
}, async () => {
  const { runStaging } = await import('../support/python-alpha-staging.mjs');
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = `python_start_${randomUUID().replaceAll('-', '')}`;
  const originalFetch = globalThis.fetch;
  const methods = [];
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.fn_actions (tenant_id text, workspace_id text, resource_id text)`);
    await admin.query(`INSERT INTO ${schema}.fn_actions VALUES ('tenant','workspace','one')`);
    const database = new URL(process.env.DATABASE_URL);
    database.searchParams.set('options', `-c search_path=${schema},public`);
    globalThis.fetch = async (url, init) => {
      methods.push(init.method);
      if (url.pathname === '/v1/platform/runtime/knative') return Response.json({ mode: 'disabled', state: 'disabled' });
      if (url.pathname.endsWith('/backend-selection')) return Response.json({ backend: 'native', generation: 1 });
      return Response.json({ workspaceId: 'workspace', tenantId: 'tenant', actionName: 'json-transform', execution: { runtime: 'python:3.14' } });
    };
    await assert.rejects(runStaging({ tenantId: 'tenant', workspaceId: 'workspace', namedWorkspaceId: 'named',
      commit: 'a'.repeat(40), functions: [{ workload: 'json-transform', functionId: 'one' }],
      namedFunctionIds: ['named-one'], reuseSeededComponent: true }, {
      DATABASE_URL: database.href, FUNCTIONS_NATIVE_ALPHA: 'true',
      FUNCTIONS_MIGRATION_OPERATOR_TOKEN: 'runtime-test-only', FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN: 'runtime-test-only',
      FUNCTIONS_MIGRATION_API_URL: 'https://api.example.test', NATIVE_WORKER_READINESS_URL: 'http://worker.example.test/ready',
    }, { inMemory: true }), /PYTHON_STARTING_SELECTION_MISMATCH/);
    assert.deepEqual(methods, ['GET', 'GET', 'GET']);
  } finally {
    globalThis.fetch = originalFetch;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
