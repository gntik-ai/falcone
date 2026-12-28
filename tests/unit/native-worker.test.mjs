import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';
import { createResourceStepClient, createAssertionSigner, createEngineClient, createFunctionInvoker, createNativeStore, createNativeWorker,
  executeNativeTask, loadConfig, startNativeHost, nativePoolConfig } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { executePostgresData } from '../../apps/control-plane-executor/src/runtime/postgres-data-executor.mjs';

import { createNativeRunStore } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';
import { createExecutionCredentialStore, newExecutionCredential } from '../../packages/internal-contracts/src/flow-execution-credentials.mjs';

const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
const config = { issuer: 'worker', audience: 'engine', caller: 'hosted', keyId: 'kid', actorSubject: 'worker',
  concurrency: 8, workspaceConcurrency: 2, graceMs: 200, requestTimeoutMs: 5000, excludeFunctions: [] };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const assertion = createAssertionSigner(config, privateKey);
const task = (extra = {}) => ({ ...scope, type: 'http.request', runId: 'run-a', rootRunId: 'run-a',
  operationId: 'op', attemptId: 'attempt', fencingToken: '1', expectedRevision: '0',
  leaseUntil: new Date(Date.now() + 10000).toISOString(), input: {}, ambiguous: false, ...extra });
const store = { owns: async () => true, credential: async () => 'unused', scopes: async () => [scope] };
async function until(predicate, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!predicate()) { if (Date.now() >= end) throw new Error('Timed out'); await delay(5); }
}
async function fakeEngine(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const token = req.headers.authorization?.slice(7);
      const [h, p, s] = token.split('.');
      assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'EdDSA', typ: 'JWT', kid: config.keyId });
      assert.ok(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')));
      const claims = JSON.parse(Buffer.from(p, 'base64url'));
      const now = Math.floor(Date.now() / 1000);
      for (const name of ['iat', 'nbf', 'exp']) assert.ok(Number.isInteger(claims[name]));
      assert.ok(claims.nbf <= now && claims.iat <= now && claims.exp > now);
      assert.equal(claims.exp - claims.iat, 60);
      const request = { path: req.url, body: JSON.parse(body), raw: body, claims, token, headers: req.headers };
      requests.push(request);
      const result = await handler(request);
      res.writeHead(result?.httpStatus ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result?.body === undefined ? result ?? null : result.body));
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, origin: `http://127.0.0.1:${server.address().port}` };
}

test('native entry point and dependency graph load with Temporal forbidden', async () => {
  const build = spawnSync('pnpm', ['--dir', 'apps/workflow-worker', 'build'], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import Module, { register } from 'node:module';
    const originalLoad = Module._load;
    Module._load = function(specifier, ...args) {
      if (specifier.startsWith('@temporalio/')) throw new Error('Temporal forbidden');
      return originalLoad.call(this, specifier, ...args);
    };
    register('./tests/fixtures/workflow-native-tasks-loader.mjs', { parentURL: import.meta.url, data: { forbidTemporal: true } });
    await import('./apps/workflow-worker/dist/native-worker.js');
    const runtime = await import('./apps/workflow-worker/dist/native-worker-runtime.mjs');
    if (runtime.NATIVE_TASK_TYPES.length !== 8) throw Error('missing types');
    const { wireActivityDeps } = await import('./apps/workflow-worker/dist/worker-deps.mjs');
    const wired = await wireActivityDeps(); await wired.close();
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('configuration validates identity, origins and concurrency', async () => {
  const env = Object.fromEntries(Object.entries({ ENGINE_URL: 'http://127.0.0.1:1234', ISSUER: 'worker',
    AUDIENCE: 'engine', CALLER: 'hosted', KEY_ID: 'kid', ACTOR_SUBJECT: 'worker', SIGNING_KEY_FILE: '/mounted/key' })
    .map(([k, v]) => [`NATIVE_WORKER_${k}`, v]));
  assert.equal((await loadConfig(env)).concurrency, 8);
  assert.equal((await loadConfig(env)).workspaceConcurrency, 2);
  await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_CONCURRENCY: '0' }));
  await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_INVOKE_URL: 'https://control.example' }));
  await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_ENGINE_URL: 'http://engine.example' }));
});

test('refused begin never executes or reports; lost lease aborts through context and reports nothing', async t => {
  for (const refused of [true, false]) {
    let ran = false, aborted = false;
    const fake = await fakeEngine(t, request => request.path.endsWith('/begin') ? { accepted: !refused } : { accepted: false });
    await executeNativeTask({ scope, task: task({ leaseUntil: new Date(Date.now() + 3000).toISOString() }), store, config,
      assertion, engine: createEngineClient({ ...config, engineOrigin: fake.origin }, assertion),
      run: async input => { ran = true; await once(input.context.signal, 'abort'); aborted = true; return {}; } });
    assert.equal(ran, !refused); assert.equal(aborted, !refused);
    assert.ok(fake.requests.every(r => ['/worker/begin', '/worker/heartbeat'].includes(r.path)));
  }
});

test('heartbeat renews at a third of the lease and preserves report identity', async t => {
  const fake = await fakeEngine(t, request => request.path.endsWith('/heartbeat')
    ? { accepted: true, leaseUntil: new Date(Date.now() + 3000).toISOString() } : { accepted: true });
  await executeNativeTask({ scope, task: task({ leaseUntil: new Date(Date.now() + 3000).toISOString() }), store, config,
    assertion, engine: createEngineClient({ ...config, engineOrigin: fake.origin }, assertion),
    run: async () => { await until(() => fake.requests.filter(r => r.path.endsWith('/heartbeat')).length >= 2, 10000); return { done: true }; } });
  assert.ok(fake.requests.filter(r => r.path.endsWith('/heartbeat')).length >= 2);
  const report = fake.requests.at(-1);
  assert.equal(report.path, '/worker/complete'); assert.equal(report.body.attemptId, 'attempt');
  assert.deepEqual(report.body.output, { done: true });
});

test('engine outage during a step aborts it and suppresses reports', async t => {
  const fake = await fakeEngine(t, r => r.path.endsWith('/begin') ? { accepted: true } : { httpStatus: 503, body: {} });
  let aborted = false;
  await executeNativeTask({ scope, task: task({ leaseUntil: new Date(Date.now() + 3000).toISOString() }), store, config, assertion,
    engine: createEngineClient({ ...config, engineOrigin: fake.origin }, assertion),
    run: async input => { await once(input.context.signal, 'abort'); aborted = true; } });
  assert.equal(aborted, true);
  assert.ok(!fake.requests.some(r => /complete|fail/.test(r.path)));
});

test('oversized outputs fail non-retryable without reporting output or sensitive error text', async () => {
  for (const [run, code, retryable] of [
    [async () => 'x'.repeat(1024 * 1024 + 1), 'OUTPUT_TOO_LARGE', false],
    [async () => { throw new Error('sensitive-token'); }, 'TASK_FAILED', true],
  ]) {
    const reports = [];
    await executeNativeTask({ scope, task: task(), store, config, assertion, run,
      engine: async (s, op, body) => { if (op === 'begin') return { accepted: true }; reports.push({ op, body }); } });
    assert.equal(reports[0].op, 'fail');
    assert.equal(reports[0].body.error.code, code);
    assert.equal(reports[0].body.error.retryable, retryable);
    assert.ok(!JSON.stringify(reports).includes('sensitive-token'));
  }
});

test('round-robin claims enforce total and per-workspace limits without starving a busy peer', async () => {
  const scopes = [scope, { tenantId: 'tenant-b', workspaceId: 'workspace-b' }, { tenantId: 'tenant-c', workspaceId: 'workspace-c' }];
  const claims = [], current = new Map(), peaks = new Map(); let total = 0, peak = 0;
  const worker = createNativeWorker({ config: { ...config, concurrency: 3, workspaceConcurrency: 2 }, assertion,
    store: { ...store, scopes: async () => scopes },
    engine: async (s, op) => {
      if (op === 'claim') { claims.push(s.workspaceId); return task({ ...s }); }
      return { accepted: true };
    },
    run: async input => {
      const key = input.tenant.workspaceId;
      current.set(key, (current.get(key) ?? 0) + 1); peaks.set(key, Math.max(peaks.get(key) ?? 0, current.get(key)));
      peak = Math.max(peak, ++total); await delay(40); --total; current.set(key, current.get(key) - 1); return {};
    },
  });
  await until(() => claims.length >= 9); worker.stop(); await worker.done;
  assert.deepEqual(claims.slice(0, 3), scopes.map(s => s.workspaceId));
  assert.ok(peak <= 3); assert.ok([...peaks.values()].every(n => n <= 2));
});

test('idle polling backs off to two seconds and excludes functions without internal URL', async () => {
  const times = [], types = [];
  const worker = createNativeWorker({ config, store, assertion, engine: async (s, op, body) => {
    times.push(Date.now()); types.push(body.taskTypes); return null;
  } });
  await until(() => times.length >= 7, 6500); worker.stop(); await worker.done;
  assert.ok(times[6] - times[5] >= 1900);
  assert.ok(types.every(list => list.length === 6 && !list.includes('functions.invoke') && !list.includes('email.send')));
});

test('database outage stops claiming, loses readiness, and recovers without logging secrets', async () => {
  const logs = []; let down = true, claims = 0;
  const worker = createNativeWorker({ config, assertion, log: line => logs.push(line),
    store: { ...store, scopes: async () => { if (down) throw new Error('database-token'); return [scope]; } },
    engine: async () => { claims++; return null; } });
  await until(() => logs.length > 0);
  assert.equal(worker.ready, false); assert.equal(claims, 0);
  down = false; await until(() => claims > 0); assert.equal(worker.ready, true);
  worker.stop(); await worker.done; assert.ok(!logs.join('').includes('database-token'));
});

test('shutdown stops claims and allows steps to finish; grace aborts an unfinished step', async () => {
  for (const finish of [true, false]) {
    let started = false, aborted = false, reports = 0, claims = 0;
    const worker = createNativeWorker({ config: { ...config, concurrency: 1, graceMs: 90 }, store, assertion,
      engine: async (s, op) => { if (op === 'claim') { claims++; return task(); } if (op === 'begin') return { accepted: true }; reports++; },
      run: async input => { started = true;
        if (finish) await delay(30);
        else { await once(input.context.signal, 'abort'); aborted = true; }
        return {};
      },
    });
    await until(() => started); const before = claims; worker.stop(); await worker.done; await delay(10);
    assert.equal(claims, before); assert.equal(aborted, !finish); assert.equal(reports, finish ? 1 : 0);
  }
});

test('real PostgreSQL and fake engine isolate concurrent tenant flows and reject bad credentials', { skip: !process.env.DATABASE_URL }, async t => {
  const schema = `native_worker_${process.pid}_${Date.now()}`;
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`CREATE DATABASE ${schema}`);
  const databaseUrl = new URL(process.env.DATABASE_URL); databaseUrl.pathname = `/${schema}`;
  const pool = new pg.Pool({ connectionString: databaseUrl.href });
  // FORCE teardown can disconnect an idle client while the final poll settles.
  const poolErrors = [];
  pool.on('error', () => poolErrors.push('DATABASE_UNAVAILABLE'));
  t.after(async () => { await pool.end(); await admin.query(`DROP DATABASE ${schema} WITH (FORCE)`); await admin.end(); });
  await createNativeRunStore(pool).ensureSchema();
  await createExecutionCredentialStore({ pool }).ensureSchema();
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE records (id text PRIMARY KEY, tenant_id text, workspace_id text, value text)`);
  const scopes = [scope, { tenantId: 'tenant-b', workspaceId: 'workspace-b' }];
  const tasks = new Map(), completed = [], failures = [], tokens = [];
  for (const [i, s] of scopes.entries()) {
    const runId = `run-${i}`, token = mintExecutionToken(s.tenantId, s.workspaceId); tokens.push(token);
    await createNativeRunStore(pool).set(`exec-${i}`, { ...s, flowId: 'flow', version: 1, runId });
    await createExecutionCredentialStore({ pool }).insert(newExecutionCredential({ ...s, workflowId: `exec-${i}`, runId, token }).row);
    await pool.query('INSERT INTO records VALUES ($1,$2,$3,$4)', [`record-${i}`, s.tenantId, s.workspaceId, `private-${i}`]);
    tasks.set(s.workspaceId, [
      task({ ...s, runId, rootRunId: runId, type: 'http.request', input: { url: 'https://example.com' } }),
      task({ ...s, runId, rootRunId: runId, type: 'db.query', input: { operation: 'list', databaseName: 'postgres', schemaName: 'public', tableName: 'records' } }),
      task({ ...s, runId, rootRunId: runId, type: 'functions.invoke', target: `fn-${i}`, input: { value: i } }),
    ]);
  }
  const fake = await fakeEngine(t, async r => {
    if (r.path.startsWith('/v1/internal/')) {
      assert.equal(r.claims.aud, 'internal-invoke');
      assert.equal(r.claims.bodySha256, createHash('sha256').update(r.raw).digest('hex'));
      assert.equal(r.headers['x-flow-execution-token'], undefined);
      assert.deepEqual(Object.keys(r.body), ['operationId', 'attemptId', 'actionId', 'params']);
      const rows = await pool.query('SELECT tenant_id, workspace_id FROM flow_native_runs WHERE run_id=$1', [r.claims.runId]);
      assert.equal(rows.rows[0].tenant_id, r.claims.tenantId);
      assert.equal(rows.rows[0].workspace_id, r.claims.workspaceId);
      return { status: 'success', activationId: 'act_test', result: r.claims.tenantId, error: null };
    }
    assert.equal(r.claims.aud, 'engine');
    if (r.path.endsWith('/claim')) { const next = tasks.get(r.claims.workspaceId)?.shift(); return next ? { ...next, leaseUntil: new Date(Date.now() + 100000).toISOString() } : null; }
    if (r.path.endsWith('/complete')) completed.push({ tenant: r.claims.tenantId, ...r.body });
    if (r.path.endsWith('/fail')) failures.push(r.body.error);
    return { accepted: true };
  });
  const cfg = { ...config, engineOrigin: fake.origin, invokeOrigin: fake.origin, invokeAudience: 'internal-invoke' };
  const engine = createEngineClient(cfg, assertion), realStore = createNativeStore(pool);
  const deps = { pgRegistry: { async withWorkspaceClient(workspace, identity, callback) {
    assert.equal(identity.workspaceId, workspace); const client = await pool.connect();
    try { await client.query('BEGIN'); const result = await callback(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  } }, executePostgresData,
  resolver: async () => [{ address: '93.184.216.34', family: 4 }], dispatcherFactory: async () => ({}),
  http: async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }),
  };
  const worker = createNativeWorker({ config: cfg, store: realStore, engine, deps, assertion });
  await until(() => completed.length + failures.length >= 6, 30000); worker.stop(); await worker.done;
  assert.deepEqual(failures, []); assert.equal(completed.length, 6);
  const functionReports = completed.filter(report => typeof report.output.result === 'string');
  assert.equal(functionReports.length, 2);
  assert.ok(functionReports.every(report => report.output.result === report.tenant));
  for (const report of completed.filter(r => r.output.result?.rows)) {
    assert.ok(JSON.stringify(report.output).includes(report.tenant === 'tenant-a' ? 'private-0' : 'private-1'));
    assert.ok(!JSON.stringify(report.output).includes(report.tenant === 'tenant-a' ? 'private-1' : 'private-0'));
  }
  const dbReports = completed.filter(r => JSON.stringify(r.output).includes('private-'));
  assert.equal(dbReports.length, 2);
  const logs = [];
  const log = line => logs.push(JSON.parse(line));
  const badTask = () => task({ rootRunId: 'run-0', runId: 'run-0', input: { url: 'https://example.com' } });
  await pool.query("UPDATE flow_execution_credentials SET tenant_id='tenant-b' WHERE run_id='run-0'");
  await executeNativeTask({ scope, task: badTask(), store: realStore, engine, config: cfg, assertion, deps, log, metadataWaitMs: 100 });
  assert.equal(failures.at(-1).code, 'EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED');
  await pool.query("UPDATE flow_execution_credentials SET tenant_id='tenant-a', expires_at=now()-interval '1 second' WHERE run_id='run-0'");
  await executeNativeTask({ scope, task: badTask(), store: realStore, engine, config: cfg, assertion, deps, log, metadataWaitMs: 100 });
  assert.equal(failures.at(-1).code, 'EXECUTION_CREDENTIAL_EXPIRED');
  await pool.query("DELETE FROM flow_execution_credentials WHERE run_id='run-0'");
  await executeNativeTask({ scope, task: badTask(), store: realStore, engine, config: cfg, assertion, deps, log, metadataWaitMs: 100 });
  assert.equal(failures.at(-1).code, 'EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED');
  assert.ok(failures.every(f => f.retryable === false));
  assert.equal(logs.length, 3);
  assert.deepEqual(logs.map(row => row.code), failures.map(row => row.code));
  assert.ok(logs.every(row => row.runId === 'run-0' && row.operationId === 'op' && row.attemptId === 'attempt' && row.tenantId === scope.tenantId && row.workspaceId === scope.workspaceId));
  assert.ok(tokens.every(token => !JSON.stringify({ failures, logs }).includes(token)));
  await pool.query("UPDATE flow_native_runs SET finished_at=now() WHERE run_id='run-0'");
  assert.deepEqual(await realStore.scopes(), [scopes[1]]);
  assert.deepEqual(poolErrors, []);
});


test('health readiness requires database, readable key and an answered engine request', async t => {
  let db = true, key = true, engine = false;
  const host = await startNativeHost({ config: { ...config, healthPort: 0 }, assertion,
    store: { ...store, probeScope: async () => scope, probe: async () => { if (!db) throw Error('unavailable'); } },
    engine: async () => null, probeEngine: async () => { if (!engine) throw Error(); },
    readKey: async () => { if (!key) throw Error('unavailable'); },
  });
  t.after(async () => { host.stop(); await host.done; });
  const url = `http://127.0.0.1:${host.server.address().port}`;
  assert.equal((await fetch(`${url}/livez`)).status, 200);
  assert.equal((await fetch(`${url}/readyz`)).status, 503);
  engine = true; assert.equal((await fetch(`${url}/readyz`)).status, 200);
  db = false; assert.equal((await fetch(`${url}/readyz`)).status, 503);
  db = true; key = false; assert.equal((await fetch(`${url}/readyz`)).status, 503);
  key = true; assert.equal((await fetch(`${url}/readyz`)).status, 200);
  assert.equal((await fetch(`${url}/unknown`)).status, 404);
});

test('SIGTERM during a step drains it and stops claiming in the native host', async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startNativeHost } from './apps/workflow-worker/src/native-worker-runtime.mjs';
    const scope = ${JSON.stringify(scope)};
    let claims = 0;
    const host = await startNativeHost({ config: { ...${JSON.stringify(config)}, healthPort: 0, concurrency: 1, graceMs: 5000 },
      store: { scopes: async () => [scope], owns: async () => true, credential: async () => 'unused', probe: async () => {} },
      assertion: () => '', readKey: async () => {},
      engine: async (scope, op) => {
        if (op === 'claim') { claims++; return { ...${JSON.stringify(task())}, leaseUntil: new Date(Date.now()+10000).toISOString() }; }
        if (op === 'begin') return { accepted: true };
        if (op === 'complete') console.log('completed');
      },
      run: async () => { console.log('started'); await new Promise(resolve => setTimeout(resolve, 500)); return {}; },
    });
    await host.done; console.log('claims=' + claims);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
  const exited = once(child, 'exit');
  try { await until(() => out.includes('started')); child.kill('SIGTERM');
    const [code] = await exited; assert.equal(code, 0, err);
    assert.match(out, /completed/); assert.match(out, /claims=1/);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
});

test('internal function failures preserve code and retryable with one invocation and no public route', async t => {
  const fake = await fakeEngine(t, r => {
    if (r.path.startsWith('/v1/internal/')) return { httpStatus: 403, body: { code: 'FUNCTION_PERMISSION_DENIED', message: 'secret-provider-token', retryable: false } };
    return { accepted: true };
  });
  const cfg = { ...config, engineOrigin: fake.origin, invokeOrigin: fake.origin, invokeAudience: 'internal' };
  await executeNativeTask({ scope, task: task({ type: 'functions.invoke', target: 'fn-1' }), store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) }, config: cfg, assertion, engine: createEngineClient(cfg, assertion) });
  assert.equal(fake.requests.filter(r => r.path.startsWith('/v1/internal/')).length, 1);
  const report = fake.requests.at(-1);
  assert.equal(report.path, '/worker/fail');
  assert.equal(report.body.error.code, 'FUNCTION_PERMISSION_DENIED');
  assert.equal(report.body.error.retryable, false);
  assert.ok(!JSON.stringify(report).includes('secret-provider-token'));
});

test('named workspaces exclude functions even when the internal route is configured', async () => {
  const scopes = [scope, { tenantId: 'tenant-b', workspaceId: 'workspace-b' }], seen = [];
  const worker = createNativeWorker({ config: { ...config, invokeOrigin: 'https://control.example', excludeFunctions: ['workspace-a'] },
    store: { ...store, scopes: async () => scopes }, assertion,
    engine: async (s, op, body) => { seen.push([s.workspaceId, body.taskTypes]); return null; },
  });
  await until(() => seen.length >= 2); worker.stop(); await worker.done;
  assert.ok(!seen[0][1].includes('functions.invoke')); assert.ok(seen[1][1].includes('functions.invoke'));
});

test('foreign engine scope is never begun, executed or reported', async () => {
  let called = false;
  await executeNativeTask({ scope, task: task({ tenantId: 'tenant-b' }), config, assertion, store,
    engine: async () => { called = true; }, run: async () => { called = true; } });
  assert.equal(called, false);
});

test('shutdown does not wait for an unavailable database claim discovery', async () => {
  let resolveQuery;
  const worker = createNativeWorker({ config: { ...config, graceMs: 30 }, assertion,
    store: { ...store, scopes: () => new Promise(resolve => { resolveQuery = resolve; }) },
    engine: async () => { throw Error('must not claim after shutdown'); },
  });
  await until(() => resolveQuery); worker.stop();
  await Promise.race([worker.done, delay(150).then(() => { throw Error('shutdown exceeded grace'); })]);
  resolveQuery([scope]);
});

test('default limits admit eight total tasks and only two in a workspace', async () => {
  const scopes = Array.from({ length: 6 }, (_, i) => ({ tenantId: `tenant-${i}`, workspaceId: `workspace-${i}` }));
  const claims = [], started = []; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const worker = createNativeWorker({ config: { ...config, graceMs: 2000 }, assertion,
    store: { ...store, scopes: async () => scopes },
    engine: async (s, op) => { if (op === 'claim') { claims.push(s.workspaceId); return task({ ...s }); } return { accepted: true }; },
    run: async input => { started.push(input.tenant.workspaceId); await gate; return {}; },
  });
  try {
    await until(() => started.length === 8); await delay(150);
    assert.equal(claims.length, 8);
    assert.equal(Math.max(...scopes.map(s => claims.filter(w => w === s.workspaceId).length)), 2);
    assert.equal(new Set(started).size, 6);
  } finally { worker.stop(); release(); await worker.done; }
});

test('native activity pools handle real PostgreSQL idle disconnections without exposing database errors', { skip: !process.env.DATABASE_URL }, async t => {
  const { createConnectionRegistry } = await import('../../apps/control-plane-executor/src/runtime/connection-registry.mjs');
  const errors = [], admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const registry = createConnectionRegistry({ resolveConnection: async () => ({ dsn: process.env.DATABASE_URL }),
    onPoolError: () => errors.push('DATABASE_UNAVAILABLE') });
  t.after(async () => { await registry.end(); await admin.end(); });
  const pid = await registry.withWorkspaceClient(scope.workspaceId, scope,
    async client => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await until(() => errors.length > 0);
  assert.deepEqual(errors, ['DATABASE_UNAVAILABLE']);
  assert.equal(await registry.withWorkspaceClient(scope.workspaceId, scope, async client => (await client.query('SELECT 1 AS n')).rows[0].n), 1);
});

test('native metadata pool applies the shared fail-closed PostgreSQL TLS resolver', () => {
  assert.deepEqual(nativePoolConfig(config, { PGSSLMODE: 'require' }).ssl, { rejectUnauthorized: false });
  assert.throws(() => nativePoolConfig(config, { PGSSLMODE: 'verify-full', NODE_ENV: 'production' }), /PGSSLROOTCERT/);
});

test('start metadata may appear after claim while the worker holds its lease', async () => {
  let visible = false, credentialVisible = false, ran = false;
  const reports = [];
  const timer = setTimeout(() => { visible = true; }, 60);
  const credentialTimer = setTimeout(() => { credentialVisible = true; }, 130);
  try {
    await executeNativeTask({ scope, task: task(), config, assertion,
      store: { owns: async () => visible, credential: async () => {
        if (!credentialVisible) {
          const { TaskError } = await import('../../apps/workflow-worker/src/activities/task-context.mjs');
          throw new TaskError('EXECUTION_CREDENTIAL_MISSING_OR_MISMATCHED', 'redacted', false);
        }
        return 'unused';
      } },
      engine: async (s, op) => { if (op === 'begin') return { accepted: true }; reports.push(op); },
      run: async () => { ran = true; return {}; },
    });
    assert.equal(ran, true); assert.deepEqual(reports, ['complete']);
  } finally { clearTimeout(timer); clearTimeout(credentialTimer); }
});

test('a refused workspace does not prevent healthy claims or database readiness', async () => {
  const other = { tenantId: 'tenant-b', workspaceId: 'workspace-b' };
  let healthy = 0;
  const logs = [];
  const worker = createNativeWorker({ config, assertion, log: line => logs.push(line),
    store: { ...store, scopes: async () => [scope, other] },
    engine: async (s, op) => {
      if (op === 'claim' && s === scope) throw Error('private-error');
      if (op === 'claim') { healthy++; return null; }
    },
  });
  try { await until(() => healthy >= 3); assert.equal(worker.ready, true); }
  finally { worker.stop(); await worker.done; }
  assert.ok(logs.length >= 1); assert.ok(!logs.join('').includes('private-error'));
});

test('saturated worker wakes immediately when a task releases its slot', async () => {
  let claims = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const worker = createNativeWorker({ config: { ...config, concurrency: 1 }, store, assertion,
    engine: async (s, op) => op === 'claim' ? (claims++, task()) : { accepted: true },
    run: async () => { await gate; return {}; },
  });
  try {
    await until(() => claims === 1); await delay(1200);
    const freed = Date.now(); release(); await until(() => claims >= 2);
    assert.ok(Date.now() - freed < 500);
  } finally { worker.stop(); release(); await worker.done; }
});

test('saturated worker bounds scope queries with an idle second workspace', async () => {
  const other = { tenantId: 'tenant-b', workspaceId: 'workspace-b' };
  let queries = 0, running = 0, claims = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const worker = createNativeWorker({ config: { ...config, concurrency: 2, workspaceConcurrency: 2 }, assertion,
    store: { ...store, scopes: async () => { queries++; return [scope, other]; } },
    engine: async (s, op) => {
      if (op === 'claim') { claims++; return s === scope ? task() : null; }
      return { accepted: true };
    },
    run: async () => { running++; await gate; return {}; },
  });
  try {
    await until(() => running === 2);
    const before = queries, claimed = claims;
    await delay(2500);
    assert.ok(queries - before <= 2, `saturated worker made ${queries - before} scope queries`);
    assert.equal(claims, claimed);
    const freed = Date.now(); release();
    await until(() => claims > claimed);
    assert.ok(Date.now() - freed < 500, 'completion wakes the saturated poll wait');
  } finally { worker.stop(); release(); await worker.done; }
});

test('a hanging workspace claim leaves healthy workspace capacity available', async () => {
  const other = { tenantId: 'tenant-b', workspaceId: 'workspace-b' };
  let healthy = 0;
  const worker = createNativeWorker({ config: { ...config, concurrency: 2, workspaceConcurrency: 1 }, assertion,
    log: () => {}, store: { ...store, scopes: async () => [scope, other] },
    engine: async (s, op, body, signal) => {
      if (op === 'claim' && s === scope) { await once(signal, 'abort'); throw Error('unavailable'); }
      if (op === 'claim') return task({ ...other });
      return { accepted: true };
    }, run: async () => { healthy++; await delay(10); return {}; },
  });
  try { await until(() => healthy >= 3, 2000); assert.equal(worker.ready, true); }
  finally { worker.stop(); await worker.done; }
});

test('function invocation outlives the short engine request deadline', async t => {
  const fake = await fakeEngine(t, async r => {
    if (r.path.startsWith('/v1/internal/')) { await delay(150); return { status: 'success', activationId: 'act_test', result: 'done', error: null }; }
    return { accepted: true };
  });
  const cfg = { ...config, requestTimeoutMs: 40, invokeOrigin: fake.origin, invokeAudience: 'internal' };
  const reports = [];
  await executeNativeTask({ scope, task: task({ type: 'functions.invoke', target: 'fn' }), config: cfg, assertion,
    store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    engine: async (s, op, body) => { if (op === 'begin') return { accepted: true }; reports.push({ op, body }); },
  });
  assert.equal(reports[0].op, 'complete');
  assert.equal(reports[0].body.output.result, 'done');
});

test('ambiguous function transport failures are non-retryable', async () => {
  const reports = [];
  await executeNativeTask({ scope, task: task({ type: 'functions.invoke', target: 'fn' }),
    config: { ...config, invokeOrigin: 'https://control.example' }, assertion,
    store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    fetchImpl: async () => { throw Error('secret'); }, log: () => {},
    engine: async (s, op, body) => { if (op === 'begin') return { accepted: true }; reports.push(body); },
  });
  assert.equal(reports[0].error.code, 'FUNCTION_INVOKE_OUTCOME_UNKNOWN');
  assert.equal(reports[0].error.retryable, false);
});

for (const [type, input, dependency] of [
  ['storage.put', { bucketId: 'b', objectKey: 'k', body: 'YQ==' }, 'http'],
  ['storage.get', { bucketId: 'b', objectKey: 'k' }, 'http'],
  ['llm.complete', { model: 'model', prompt: 'hello' }, 'executeLlmComplete'],
  ['events.publish', { topic: 'topic', messages: [{ value: 'hello' }] }, 'executeEvents'],
  ['db.query', { operation: 'list' }, 'executePostgresData'],
]) test(`lost lease cancels real ${type} and releases an uncooperative adapter`, async () => {
  let receivedSignal;
  const reports = [];
  const started = Date.now();
  await executeNativeTask({ scope, task: task({ type, input, leaseUntil: new Date(Date.now() + 300).toISOString() }),
    config: { ...config, invokeOrigin: 'https://control.example', invokeAudience: 'internal' }, assertion,
    fetchImpl: (url, opts) => { receivedSignal = opts.signal; return new Promise(() => {}); }, store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    deps: { [dependency]: (...args) => {
      receivedSignal = (dependency === 'http' || dependency === 'executePostgresData' ? args[1] : args[0]).signal;
      return new Promise(() => {});
    } },
    engine: async (s, op) => { if (op === 'begin') return { accepted: true }; if (op === 'heartbeat') return { accepted: false }; reports.push(op); },
  });
  assert.ok(receivedSignal?.aborted);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(reports, []);
});

test('transient heartbeat failure retries within the current lease', async () => {
  let beats = 0;
  const reports = [];
  await executeNativeTask({ scope, task: task({ leaseUntil: new Date(Date.now() + 600).toISOString() }), config, assertion, store,
    engine: async (s, op) => {
      if (op === 'begin') return { accepted: true };
      if (op === 'heartbeat') { if (++beats === 1) throw Error('network'); return { accepted: true, leaseUntil: new Date(Date.now() + 600).toISOString() }; }
      reports.push(op);
    }, run: async ({ context }) => { await delay(450); assert.equal(context.signal.aborted, false); return {}; },
  });
  assert.ok(beats >= 2); assert.deepEqual(reports, ['complete']);
});

test('database failure after begin is sanitized, retryable and recovers', { skip: !process.env.DATABASE_URL }, async t => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  client.on('error', () => {});
  const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  t.after(async () => { client.release(true); await pool.end(); });
  const reports = [], logs = [];
  let disconnected = false;
  const engine = async (s, op, body) => {
    if (op === 'begin') {
      if (!disconnected) {
        await pool.query('SELECT pg_terminate_backend($1)', [pid]);
        disconnected = true;
        await delay(20);
      }
      return { accepted: true };
    }
    reports.push({ op, body });
  };
  await executeNativeTask({ scope, task: task(), config, assertion, store: createNativeStore(client), engine, log: line => logs.push(line) });
  assert.deepEqual(reports[0].body.error, { code: 'DATABASE_UNAVAILABLE', message: 'DATABASE_UNAVAILABLE', reason: 'DATABASE_UNAVAILABLE', retryable: true });
  assert.ok(!JSON.stringify({ reports, logs }).match(/terminat|connection|SELECT/));
  assert.equal((await pool.query('SELECT 1 AS recovered')).rows[0].recovered, 1);
  await executeNativeTask({ scope, task: task(), config, assertion, store, engine, run: async () => ({ recovered: true }) });
  assert.equal(reports[1].op, 'complete');
});

test('lost lease reaches the LLM provider HTTP transport through runTask', async () => {
  const { createLlmExecutor, createLlmProviderStore } = await import('../../apps/control-plane-executor/src/runtime/llm-executor.mjs');
  let receivedSignal;
  const executor = createLlmExecutor({
    providerStore: createLlmProviderStore(), endpointResolver: async () => ['93.184.216.34'],
    secretResolver: () => 'synthetic-provider-value',
    fetchImpl: async (url, init) => { receivedSignal = init.signal; return new Promise(() => {}); },
  });
  await executor.setProvider(scope.workspaceId, { tenantId: scope.tenantId, providerType: 'openai',
    endpoint: 'https://provider.example/chat', allowedModels: ['model'], defaultModel: 'model', secretRef: { name: 'BYOK_TEST' } });
  await executeNativeTask({ scope, task: task({ type: 'llm.complete', input: { model: 'model', prompt: 'hello' }, leaseUntil: new Date(Date.now() + 600).toISOString() }),
    config: { ...config, invokeOrigin: 'https://control.example', invokeAudience: 'internal' }, assertion,
    store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).pathname, '/v1/internal/flow-runs/run-a/ai-completions');
      const { params } = JSON.parse(init.body);
      return Response.json(await executor.complete(scope.workspaceId, { ...params, ...scope, signal: init.signal }));
    },
    engine: async (s, op) => {
      if (op === 'begin') return { accepted: true };
      if (op === 'heartbeat') return { accepted: false };
      assert.fail('Lost lease must not report');
    },
  });
  assert.ok(receivedSignal?.aborted);
});

test('invoke configuration accepts only loopback or cluster HTTP hosts and keeps engine TLS rules', async () => {
  const env = Object.fromEntries(Object.entries({ ENGINE_URL: 'https://engine.example', ISSUER: 'worker',
    AUDIENCE: 'engine', CALLER: 'hosted', KEY_ID: 'kid', ACTOR_SUBJECT: 'worker', SIGNING_KEY_FILE: '/mounted/key', INVOKE_AUDIENCE: 'invoke' })
    .map(([k, v]) => [`NATIVE_WORKER_${k}`, v]));
  for (const host of ['control-plane', 'control-plane.ns.svc', 'control-plane.ns.svc.cluster.local']) {
    assert.equal((await loadConfig({ ...env, NATIVE_WORKER_INVOKE_URL: `http://${host}` })).invokeOrigin, `http://${host}`);
    await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_ENGINE_URL: `http://${host}` }));
  }
  for (const host of ['example.com', 'x.svc.example.com', '[2001:db8::1]']) {
    await assert.rejects(loadConfig({ ...env, NATIVE_WORKER_INVOKE_URL: `http://${host}` }));
  }
});

test('Function client sends exact contract bytes and hash, preserves refusals and bounds unknown outcomes', async t => {
  const cfg = { ...config, invokeAudience: 'invoke' };
  const fake = await fakeEngine(t, r => {
    assert.equal(r.path, '/v1/internal/flow-runs/run-a/function-invocations');
    assert.equal(r.raw, JSON.stringify({ operationId: 'op', attemptId: 'attempt', actionId: 'fn', params: { x: 1 } }));
    assert.equal(r.claims.bodySha256, createHash('sha256').update(r.raw).digest('hex'));
    assert.equal(r.claims.aud, 'invoke');
    assert.equal(r.claims.iss, config.issuer);
    assert.equal(r.claims.sub, config.caller);
    assert.equal(r.claims.tenantId, scope.tenantId);
    assert.equal(r.claims.workspaceId, scope.workspaceId);
    assert.equal(r.claims.runId, 'run-a');
    assert.match(r.claims.jti, /^[0-9a-f-]{36}$/);
    for (const value of [r.body.operationId, r.body.attemptId, r.body.actionId, r.claims.runId]) {
      assert.equal(typeof value, 'string');
      assert.ok(value.length >= 1 && value.length <= 256);
    }
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(r.headers['x-flow-execution-token'], undefined);
    return { status: 'success', activationId: 'act_test', result: { ok: true }, error: null };
  });
  const invoke = createFunctionInvoker({ ...cfg, invokeOrigin: fake.origin }, assertion, scope, task());
  assert.deepEqual(await invoke({ name: 'fn', payload: { x: 1 } }), { status: 'success', activationId: 'act_test', result: { ok: true }, error: null });
  for (const retryable of [true, false]) {
    const refused = createFunctionInvoker(cfg, assertion, scope, task(), undefined, async () =>
      new Response(JSON.stringify({ code: 'GW_ADMISSION_UNAVAILABLE', message: 'secret', retryable }), { status: 503 }));
    await assert.rejects(refused({ name: 'fn', payload: {} }), error => error.code === 'GW_ADMISSION_UNAVAILABLE' && error.retryable === retryable && !error.message.includes('secret'));
  }
  let timeout;
  const timed = createFunctionInvoker(cfg, assertion, scope, task(), undefined,
    async (url, options) => { await once(options.signal, 'abort'); throw Error('secret'); },
    ms => { timeout = ms; return AbortSignal.timeout(10); });
  // Keep the process alive while the injected unreferenced timeout fires.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(timed({ name: 'fn', payload: {} }), e => e.code === 'FUNCTION_INVOKE_OUTCOME_UNKNOWN' && e.retryable === false); }
  finally { clearTimeout(keepAlive); }
  assert.equal(timeout, 90000);
});

test('readiness probes empty and finished-only routing tables without claiming and recovers after database loss', { skip: !process.env.DATABASE_URL }, async t => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const schema = `native_probe_${process.pid}_${Date.now()}`;
  await pool.query(`CREATE SCHEMA ${schema}`);
  const scoped = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => { await scoped.end(); await pool.query(`DROP SCHEMA ${schema} CASCADE`); await pool.end(); });
  await createNativeRunStore(scoped).ensureSchema();
  const realStore = createNativeStore(scoped);
  let engineDown = false, dbDown = false;
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.writeHead(engineDown ? 503 : req.url === '/worker/begin' && body === '{}' ? 400 : 200); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const engineOrigin = `http://127.0.0.1:${server.address().port}`;
  const host = await startNativeHost({ config: { ...config, engineOrigin, healthPort: 0 }, assertion,
    store: { ...realStore, probe: async () => { if (dbDown) throw Error('idle connection lost'); await realStore.probe(); } },
    engine: async () => { throw Error('must never claim'); }, readKey: async () => {} });
  t.after(async () => { host.stop(); await host.done; });
  const ready = () => fetch(`http://127.0.0.1:${host.server.address().port}/readyz`);
  assert.equal((await ready()).status, 200);
  assert.equal(requests.at(-1).url, '/readyz');
  await createNativeRunStore(scoped).set('exec', { ...scope, flowId: 'flow', version: 1, runId: 'run' });
  await scoped.query('UPDATE flow_native_runs SET finished_at=now()');
  assert.equal((await ready()).status, 200);
  assert.equal(requests.at(-1).url, '/worker/begin');
  assert.equal(requests.at(-1).body, '{}');
  assert.ok(requests.at(-1).auth.startsWith('Bearer '));
  engineDown = true; assert.equal((await ready()).status, 503);
  engineDown = false; assert.equal((await ready()).status, 200);
  dbDown = true;
  scoped.on('error', () => {}); scoped.emit('error', Error('connection lost'));
  assert.equal((await ready()).status, 503);
  dbDown = false; assert.equal((await ready()).status, 200);
  assert.ok(requests.every(r => (r.method === 'GET' && r.url === '/readyz') || (r.method === 'POST' && r.url === '/worker/begin' && r.body === '{}')));
});

test('a reclaimed ambiguous task is failed once without begin or execution', async t => {
  // Like the engine: begin is refused for a task whose step had already begun.
  const fake = await fakeEngine(t, r => ({ accepted: !r.path.endsWith('/begin') }));
  let executions = 0;
  const logs = [];
  await executeNativeTask({ scope, task: task({ ambiguous: true, fencingToken: '2' }), config, assertion, store,
    engine: createEngineClient({ ...config, engineOrigin: fake.origin }, assertion),
    log: line => logs.push(JSON.parse(line)), run: async () => { executions++; return {}; } });
  assert.deepEqual(fake.requests.map(r => r.path), ['/worker/fail']);
  assert.deepEqual(fake.requests[0].body, { runId: 'run-a', operationId: 'op', attemptId: 'attempt',
    fencingToken: '2', expectedRevision: '0',
    error: { code: 'AMBIGUOUS_INVOKE', message: 'AMBIGUOUS_INVOKE', reason: 'AMBIGUOUS_INVOKE', retryable: false } });
  assert.equal(executions, 0);
  assert.deepEqual(logs.map(row => row.code), ['AMBIGUOUS_INVOKE']);
});

test('an ambiguous task of a foreign scope is not reported', async () => {
  let calls = 0;
  await executeNativeTask({ scope, task: task({ ambiguous: true, tenantId: 'tenant-b' }), config, assertion, store,
    engine: async () => { calls++; } });
  assert.equal(calls, 0);
});

test('late start metadata is awaited for 15 seconds without holding up another workspace', async () => {
  const late = { tenantId: 'tenant-late', workspaceId: 'workspace-late' };
  const absent = { tenantId: 'tenant-absent', workspaceId: 'workspace-absent' };
  const healthy = { tenantId: 'tenant-b', workspaceId: 'workspace-b' };
  const started = Date.now(), finished = new Map(), reports = [], beats = new Set(), claimed = new Set();
  let healthyRuns = 0;
  const worker = createNativeWorker({ config: { ...config, concurrency: 3, workspaceConcurrency: 1 }, assertion, log: () => {},
    store: { ...store, scopes: async () => [late, absent, healthy],
      owns: async s => s.workspaceId === healthy.workspaceId ||
        (s.workspaceId === late.workspaceId && Date.now() - started >= 5000) },
    engine: async (s, op, body) => {
      if (op === 'claim') {
        if (s !== healthy && claimed.has(s)) return null;
        claimed.add(s);
        return task({ ...s, leaseUntil: new Date(Date.now() + 3000).toISOString() });
      }
      if (op === 'heartbeat') { beats.add(s.workspaceId); return { accepted: true, leaseUntil: new Date(Date.now() + 3000).toISOString() }; }
      if (op !== 'begin' && s !== healthy) { finished.set(s.workspaceId, Date.now() - started); reports.push([s.workspaceId, op, body.error?.code]); }
      return { accepted: true };
    },
    run: async input => { if (input.tenant.workspaceId === healthy.workspaceId) { healthyRuns++; await delay(100); } return {}; },
  });
  try { await until(() => finished.size === 2, 20000); }
  finally { worker.stop(); await worker.done; }
  assert.deepEqual(reports, [[late.workspaceId, 'complete', undefined], [absent.workspaceId, 'fail', 'RUN_SCOPE_MISMATCH']]);
  assert.ok(finished.get(late.workspaceId) >= 5000);
  assert.ok(finished.get(absent.workspaceId) >= 15000 && finished.get(absent.workspaceId) < 17000);
  assert.ok(beats.has(late.workspaceId) && beats.has(absent.workspaceId), 'the lease is renewed while waiting');
  assert.ok(healthyRuns > 20, `healthy workspace ran ${healthyRuns} tasks`);
});

test('an expired credential fails at once', async () => {
  let lookups = 0, executions = 0;
  const reports = [];
  const expired = createNativeStore({ query: async sql => {
    if (!sql.includes('flow_execution_credentials')) return { rows: [{ run_id: 'run-a' }] };
    lookups++;
    return { rows: [{ token: 'unused', expires_at: new Date(Date.now() - 1000) }] };
  } });
  const started = Date.now();
  await executeNativeTask({ scope, task: task(), config, assertion, store: expired, log: () => {},
    engine: async (s, op, body) => { if (op === 'begin') return { accepted: true }; reports.push([op, body.error]); },
    run: async () => { executions++; } });
  assert.ok(Date.now() - started < 1000);
  assert.equal(lookups, 1);
  assert.equal(executions, 0);
  assert.deepEqual(reports.map(([op, error]) => [op, error.code, error.retryable]), [['fail', 'EXECUTION_CREDENTIAL_EXPIRED', false]]);
});

for (const [type, params, output] of [
  ['storage.put', { bucketId: 'b', objectKey: 'k', body: 'YQ==' }, { status: 'success', objectKey: 'k', etag: null }],
  ['storage.get', { bucketId: 'b', objectKey: 'k' }, { status: 'success', objectKey: 'k', body: 'YQ==', contentType: 'text/plain' }],
  ['events.publish', { topic: 'orders', messages: [{ value: 'hello' }] }, { status: 'success', topic: 'orders', published: 1 }],
]) test(`native ${type} signs its body, preserves refusals and classifies unclear outcomes`, async () => {
  const cfg = { ...config, invokeOrigin: 'https://control.example', invokeAudience: 'internal' };
  const client = fetchImpl => createResourceStepClient(cfg, assertion, scope, task(), undefined, fetchImpl);
  assert.deepEqual(await client(async (url, opts) => {
    assert.equal(url, `https://control.example/v1/internal/flow-runs/run-a/${type.replace('.', '-')}`);
    const [header, payload, signature] = opts.headers.authorization.slice(7).split('.');
    assert.ok(verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.equal(claims.bodySha256, createHash('sha256').update(opts.body).digest('hex'));
    assert.deepEqual(JSON.parse(opts.body), { operationId: 'op', attemptId: 'attempt', params });
    return { status: 200, json: async () => output };
  })(type, params), output);
  for (const retryable of [true, false]) await assert.rejects(client(async () => ({ status: 403, json: async () => ({ code: 'RESOURCE_REFUSED', retryable }) }))(type, params), e => e.code === 'RESOURCE_REFUSED' && e.retryable === retryable);
  for (const fetchImpl of [async () => { throw Error('private'); }, async () => ({ status: 200, json: async () => { throw Error('truncated'); } }), async () => ({ status: 200, json: async () => ({}) })]) {
    await assert.rejects(client(fetchImpl)(type, params), e => e.code === `${type.replace('.', '_').toUpperCase()}_OUTCOME_UNKNOWN` && e.retryable === (type !== 'events.publish'));
  }
  for (const status of [500, 502, 503]) {
    for (const retryable of [undefined, 'true', null]) {
      await assert.rejects(client(async () => ({ status, json: async () => ({ code: 'CONTROL_PLANE_ERROR', message: 'private', retryable }) }))(type, params),
        e => e.code === `${type.replace('.', '_').toUpperCase()}_OUTCOME_UNKNOWN` && e.retryable === (type !== 'events.publish'));
    }
    for (const retryable of [true, false]) {
      await assert.rejects(client(async () => ({ status, json: async () => ({ code: 'RESOURCE_REFUSED', retryable }) }))(type, params),
        e => e.code === 'RESOURCE_REFUSED' && e.retryable === retryable);
    }
  }
  const reports = [];
  await executeNativeTask({ scope, task: task({ type, input: params }), config: cfg, assertion,
    store: { ...store, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId) },
    fetchImpl: async () => ({ status: 200, json: async () => output }),
    engine: async (s, op, body) => { if (op === 'begin') return { accepted: true }; reports.push({ op, body }); },
  });
  assert.equal(reports[0].op, 'complete');
  assert.deepEqual(reports[0].body.output, output);
});
