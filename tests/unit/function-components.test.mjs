import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { listPythonComponents } from '../../apps/control-plane/functions-api/revisions/component-list.mjs';
import { fetchPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { env, clock, worker, fixture, scope, hash } from '../support/python-component.mjs';

for (const identity of [null, { ...worker, isServiceAccount: false, roles: ['user'] },
  { ...worker, isServiceAccount: false, roles: ['developer'] }, { ...worker, sub: 'other-service' },
  { ...worker, invalidWorkspaceBinding: true }, { ...worker, workspaceIds: ['workspace', 'foreign'] }]) {
  test(`component list refuses identity ${JSON.stringify(identity)} before I/O`, async () => {
    await assert.rejects(listPythonComponents({ query() { assert.fail('Unexpected query'); } }, identity, { env, clock }), { code: 'ARTIFACT_NOT_FOUND' });
  });
}

test('same bytes signature selects active revision even when previous revision is returned first', async () => {
  const input = fixture();
  const records = ['previous', 'active'].map(revision_id => ({ record: { runtime_mode: 'wasm', profile: 'python',
    artifact_digest: input.artifactDigest, revision_id }, runtime_manifest: input.manifest }));
  const db = { query: async sql => ({ rows: sql.includes('function_route_generations')
    ? [{ generation: 2, targets: [{ revision_id: 'active', weight: 100 }] }] : records }) };
  const bytes = await fetchPythonComponent(db, worker, scope, input.artifactDigest + '.signature.json', {
    env, clock, objects: { get: async key => {
      assert.match(key, /\/active.signature.json$/);
      return Buffer.from('active signature');
    } },
  });
  assert.equal(bytes.toString(), 'active signature');
});

test('component list SQL isolates scopes, lists active then previous, bounds size and derives exact generations',
  { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, async t => {
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    await db.query(`CREATE TEMP TABLE function_route_generations (
      tenant_id text,workspace_id text,function_id text,generation bigint,targets jsonb,created_at timestamptz DEFAULT now())`);
    await db.query('CREATE TEMP TABLE function_revisions (tenant_id text,workspace_id text,function_id text,revision_id text,record jsonb,runtime_manifest jsonb)');
    await db.query('CREATE TEMP TABLE fn_actions (tenant_id text,workspace_id text,resource_id text,runtime text)');
    await db.query('CREATE TEMP TABLE function_builds (tenant_id text,workspace_id text,function_id text,status text,revision_id text,prepare_started_at timestamptz,prebuilt boolean DEFAULT false)');
    await db.query('CREATE TEMP TABLE function_background_calls (tenant_id text,workspace_id text,function_id text,invocation text,accepted_at timestamptz,closed_at timestamptz)');
    const evidence = Buffer.from(JSON.stringify({ componentSize: 8 }));
    const manifest = { ...fixture().manifest, provenance: { ref: 'artifact://evidence', digest: hash(evidence) } };
    const options = { env, clock, objects: { get: async () => evidence } };
    async function add(tenant, workspace, fn, revision, generation, mode = 'wasm') {
      const record = { tenant_id: tenant, workspace_id: workspace, function_id: fn, revision_id: revision,
        runtime_mode: mode, profile: 'python', artifact_digest: hash(revision) };
      await db.query('INSERT INTO function_revisions VALUES ($1,$2,$3,$4,$5,$6)', [tenant, workspace, fn, revision, record, manifest]);
      await db.query('INSERT INTO function_route_generations (tenant_id,workspace_id,function_id,generation,targets) VALUES ($1,$2,$3,$4,$5)',
        [tenant, workspace, fn, generation, JSON.stringify([{ revision_id: revision, weight: 100 }])]);
    }
    for (const [tenant, workspace] of [['tenant', 'workspace'], ['tenant', 'workspace2'], ['tenant2', 'workspace'], ['tenant2', 'workspace2']]) {
      await db.query("INSERT INTO fn_actions VALUES ($1,$2,'python-fn','python:3.12')", [tenant, workspace]);
      await add(tenant, workspace, 'python-fn', `${tenant}-${workspace}-old`, 1);
      await add(tenant, workspace, 'python-fn', `${tenant}-${workspace}-new`, 2);
    }
    await db.query("INSERT INTO fn_actions VALUES ('tenant','workspace','not-allowlisted','python:3.12')");
    await add('tenant', 'workspace', 'not-allowlisted', 'not-allowlisted', 1);
    const initial = await listPythonComponents(db, worker, options);
    assert.deepEqual(initial.components.map(c => [c.revision_id, c.active]), [['tenant-workspace-new', true], ['tenant-workspace-old', false]]);
    for (const [tenantId, workspaceId] of [['tenant', 'workspace2'], ['tenant2', 'workspace'], ['tenant2', 'workspace2']]) {
      const result = await listPythonComponents(db, { ...worker, tenantId, workspaceId }, options);
      assert.ok(result.components.every(c => c.revision_id.startsWith(`${tenantId}-${workspaceId}-`)));
    }
    assert.equal((await listPythonComponents(db, worker, options)).generation, initial.generation);
    await add('tenant2', 'workspace', 'python-fn', 'foreign-new', 3);
    assert.equal((await listPythonComponents(db, worker, options)).generation, initial.generation);
    await db.query("INSERT INTO fn_actions VALUES ('tenant','workspace','ineligible','python:3.12')");
    await add('tenant', 'workspace', 'ineligible', 'old-wasm', 1);
    await add('tenant', 'workspace', 'ineligible', 'oci', 2, 'oci');
    assert.equal((await listPythonComponents(db, worker, { ...options, env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'python-fn,ineligible' } })).generation, initial.generation);
    const bounded = await listPythonComponents(db, worker, { ...options, env: { ...env, FUNCTIONS_NATIVE_POOL_BYTES: '8' } });
    assert.equal(bounded.components.length, 1);
    assert.equal(bounded.components[0].active, true);
    assert.equal(bounded.omitted, 1);
    assert.notEqual(bounded.generation, initial.generation);
    const empty = await listPythonComponents(db, worker, { ...options, env: { ...env, FUNCTIONS_NATIVE_POOL_BYTES: '0' } });
    assert.equal(empty.components.length, 0);
    assert.equal(empty.omitted, 2);
    // A repeated publication of the same active revision does not change the answer.
    await db.query(`INSERT INTO function_route_generations SELECT tenant_id,workspace_id,function_id,3,targets,now()
      FROM function_route_generations WHERE tenant_id='tenant' AND workspace_id='workspace' AND generation=2`);
    assert.equal((await listPythonComponents(db, worker, options)).generation, initial.generation);
    const ctx = { pool: db, identity: worker, env, pythonAlphaClock: clock, pythonComponentObjects: options.objects,
      req: { headers: { 'if-none-match': `W/"${initial.generation}"` } } };
    let status, body, headers;
    const res = { writeHead(code, values) { status = code; headers = values; }, end(value) { body = value; } };
    await FN_HANDLERS.fnPythonComponents(ctx, res);
    assert.equal(status, 304);
    assert.equal(body, undefined);
    assert.equal(headers.etag, `"${initial.generation}"`);
    await add('tenant', 'workspace', 'python-fn', 'latest', 4);
    await FN_HANDLERS.fnPythonComponents(ctx, res);
    assert.equal(status, 200);
    assert.notEqual(JSON.parse(body).generation, initial.generation);
    assert.deepEqual(JSON.parse(body).components.map(c => c.revision_id), ['latest', 'tenant-workspace-new']);
    await db.query("INSERT INTO fn_actions VALUES ('tenant','workspace','second-function','python:3.12')");
    await add('tenant', 'workspace', 'second-function', 'second-active', 1);
    const newest = await listPythonComponents(db, worker, { ...options,
      env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'python-fn,second-function' } });
    assert.deepEqual(newest.components.map(c => c.revision_id), ['second-active', 'latest', 'tenant-workspace-new']);
  });

test('component list includes Functions built from source exactly as nativeEligible() accepts them',
  { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, async t => {
    const { nativeEligible } = await import('../../apps/control-plane/function-builds/mode.mjs');
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    t.after(() => db.end());
    await db.query(`CREATE TEMP TABLE function_route_generations (
      tenant_id text,workspace_id text,function_id text,generation bigint,targets jsonb,created_at timestamptz DEFAULT now())`);
    await db.query('CREATE TEMP TABLE function_revisions (tenant_id text,workspace_id text,function_id text,revision_id text,record jsonb,runtime_manifest jsonb)');
    await db.query('CREATE TEMP TABLE fn_actions (tenant_id text,workspace_id text,resource_id text,runtime text)');
    await db.query(`CREATE TEMP TABLE function_builds (tenant_id text,workspace_id text,function_id text,status text,revision_id text,prepare_started_at timestamptz,prebuilt boolean DEFAULT false)`);
    await db.query('CREATE TEMP TABLE function_background_calls (tenant_id text,workspace_id text,function_id text,invocation text,accepted_at timestamptz,closed_at timestamptz)');
    const evidence = Buffer.from(JSON.stringify({ componentSize: 8 }));
    const manifest = { ...fixture().manifest, provenance: { ref: 'artifact://evidence', digest: hash(evidence) } };
    const options = { env, clock, objects: { get: async () => evidence } };
    const on = { ...options, env: { ...env, FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'listed,both' } };
    const off = { ...options, env: { ...on.env, FUNCTIONS_SOURCE_BUILD: 'off' } };
    async function add(tenant, workspace, fn, revision, generation) {
      const record = { tenant_id: tenant, workspace_id: workspace, function_id: fn, revision_id: revision,
        runtime_mode: 'wasm', profile: 'python', artifact_digest: hash(revision) };
      await db.query('INSERT INTO function_revisions VALUES ($1,$2,$3,$4,$5,$6)', [tenant, workspace, fn, revision, record, manifest]);
      await db.query('INSERT INTO function_route_generations (tenant_id,workspace_id,function_id,generation,targets) VALUES ($1,$2,$3,$4,$5)',
        [tenant, workspace, fn, generation, JSON.stringify([{ revision_id: revision, weight: 100 }])]);
    }
    const build = (tenant, workspace, fn, status, revision) =>
      db.query('INSERT INTO function_builds VALUES ($1,$2,$3,$4,$5)', [tenant, workspace, fn, status, revision]);
    const fns = ['listed', 'both', 'built', 'failed', 'running', 'cancelled', 'other-fn', 'other-ws', 'other-tenant', 'stale', 'plain'];
    for (const fn of fns) {
      for (const [tenant, workspace] of [['tenant', 'workspace'], ['tenant', 'w2'], ['t2', 'workspace']]) {
        if (tenant === 'tenant' && workspace === 'workspace') await db.query("INSERT INTO fn_actions VALUES ($1,$2,$3,'python:3.12')", [tenant, workspace, fn]);
      }
      await add('tenant', 'workspace', fn, `${fn}-r1`, 1);
    }
    await build('tenant', 'workspace', 'built', 'succeeded', 'built-r1');
    await build('tenant', 'workspace', 'both', 'succeeded', 'both-r1');
    await build('tenant', 'workspace', 'failed', 'failed', 'failed-r1');
    await build('tenant', 'workspace', 'running', 'building', 'running-r1');
    await build('tenant', 'workspace', 'cancelled', 'cancelled', 'cancelled-r1');
    await build('tenant', 'workspace', 'other-fn', 'succeeded', 'built-r1');
    await build('tenant', 'w2', 'other-ws', 'succeeded', 'other-ws-r1');
    await build('t2', 'workspace', 'other-tenant', 'succeeded', 'other-tenant-r1');
    await build('tenant', 'workspace', 'stale', 'succeeded', 'stale-r0');
    const ids = r => [...new Set(r.components.map(c => c.action_id))].sort();
    const count = (answer, fn) => answer.components.filter(c => c.action_id === fn).length;
    // What the operator's list alone answers, computed here rather than by the code under test; newest first.
    const operatorOnly = { components: ['both', 'listed'].map(fn => ({ action_id: fn, revision_id: `${fn}-r1`,
      digest: hash(`${fn}-r1`), size: 8, active: true })), omitted: 0 };
    const expected = { generation: createHash('sha256').update(JSON.stringify(operatorOnly)).digest('hex'), ...operatorOnly };
    async function assertOffUnchanged() {
      assert.equal(JSON.stringify(await listPythonComponents(db, worker, off)), JSON.stringify(expected));
      let status, headers;
      await FN_HANDLERS.fnPythonComponents({ pool: db, identity: worker, env: off.env, pythonAlphaClock: clock,
        pythonComponentObjects: off.objects, req: { headers: {} } },
      { writeHead(code, values) { status = code; headers = values; }, end() {} });
      assert.equal(status, 200);
      assert.equal(headers.etag, `"${expected.generation}"`);
    }
    await assertOffUnchanged();
    const first = await listPythonComponents(db, worker, on);
    assert.deepEqual(ids(first), ['both', 'built', 'listed']);
    assert.equal(count(first, 'both'), 1);
    assert.notEqual(first.generation, expected.generation);
    // after an update whose build has not succeeded, the Function is not eligible
    await add('tenant', 'workspace', 'built', 'built-r2', 2);
    assert.deepEqual(ids(await listPythonComponents(db, worker, on)), ['both', 'listed']);
    // once it has, both the new active and the previous revision are listed
    await build('tenant', 'workspace', 'built', 'succeeded', 'built-r2');
    const updated = await listPythonComponents(db, worker, on);
    assert.deepEqual(updated.components.filter(c => c.action_id === 'built').map(c => [c.revision_id, c.active]),
      [['built-r2', true], ['built-r1', false]]);
    assert.equal(count(updated, 'both'), 1);
    await assertOffUnchanged();
    // the list and nativeEligible() agree for every case
    for (const [name, opts] of [['on', on], ['off', off]]) {
      const listed = ids(await listPythonComponents(db, worker, opts));
      for (const fn of fns) {
        assert.equal(listed.includes(fn), await nativeEligible(db, opts.env, { tenantId: 'tenant', workspaceId: 'workspace', resourceId: fn }), `${name}: ${fn}`);
      }
    }
  });

// Functions pools: each pool fetches with its own client, bound to one tenant and workspace.
const poolScopes = [{ tenantId: 'tenant-a', workspaceId: 'workspace-a' }, { tenantId: 'tenant-b', workspaceId: 'workspace-b' }];
const poolEnv = { ...env, FUNCTIONS_NATIVE_WORKER_SUBJECT: undefined, ALPHA_PROOF_SCOPE: 'falcone-staging' };
const poolIdentity = ({ tenantId, workspaceId }, overrides = {}) => ({ sub: `subject-${workspaceId}`, isServiceAccount: true,
  trustKind: 'platform', clientId: `sa-alpha-proof-fetcher-${workspaceId}`, tenantId, workspaceId, workspaceIds: [workspaceId], ...overrides });

function poolStore() {
  const published = poolScopes.map(({ tenantId, workspaceId }) => {
    const bytes = Buffer.from(`component of ${workspaceId}`);
    const evidence = Buffer.from(JSON.stringify({ componentSize: bytes.length }));
    const record = { tenant_id: tenantId, workspace_id: workspaceId, function_id: `fn-${workspaceId}`, revision_id: `rev-${workspaceId}`,
      runtime_mode: 'wasm', profile: 'python', artifact_digest: hash(bytes) };
    const manifest = { ...fixture(bytes).manifest, provenance: { ref: `artifact://evidence-${workspaceId}`, digest: hash(evidence) } };
    return { record, runtime_manifest: manifest, bytes, evidence };
  });
  const pool = { async query(sql, args) {
    const rows = published.filter(({ record }) => record.tenant_id === args[0] && record.workspace_id === args[1]);
    if (sql.includes('function_route_generations')) return { rows: rows.map(row => ({ ...row, active: true })) };
    return { rows: rows.filter(({ record }) => record.function_id === args[2] && record.artifact_digest === args[3]) };
  } };
  const objects = { async get(key) {
    const row = published.find(({ record }) => key.includes(`evidence-${record.workspace_id}`)
      || key.includes(Buffer.from(record.workspace_id).toString('hex')));
    if (key.startsWith('evidence-')) return row.evidence;
    return key.endsWith('.signature.json') ? Buffer.from(`signature of ${row.record.workspace_id}`) : row.bytes;
  } };
  return { pool, objects, published };
}

async function route(handler, store, identity, params = {}) {
  const response = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await FN_HANDLERS[handler]({ env: poolEnv, identity, params, pool: store.pool, pythonComponentObjects: store.objects,
    pythonAlphaClock: clock }, response);
  return response;
}

test('each pool identity lists and fetches only its own tenant and workspace', async () => {
  const store = poolStore();
  for (const [index, scoped] of poolScopes.entries()) {
    const own = store.published[index];
    const other = store.published[1 - index];
    const identity = poolIdentity(scoped);
    const listed = await route('fnPythonComponents', store, identity);
    assert.equal(listed.status, 200);
    assert.deepEqual(JSON.parse(listed.body).components.map(c => c.action_id), [own.record.function_id]);
    for (const suffix of ['', '.signature.json']) {
      const mine = { actionId: own.record.function_id, digest: own.record.artifact_digest + suffix };
      const theirs = { actionId: other.record.function_id, digest: other.record.artifact_digest + suffix };
      assert.equal((await route('fnPythonComponent', store, identity, mine)).status, 200);
      assert.equal((await route('fnPythonComponent', store, identity, theirs)).status, 404);
      // Claiming the other workspace, or the other tenant, with this pool's client is refused too.
      for (const claims of [{ workspaceId: other.record.workspace_id, workspaceIds: [other.record.workspace_id], tenantId: other.record.tenant_id },
        { tenantId: other.record.tenant_id }]) {
        assert.equal((await route('fnPythonComponent', store, poolIdentity(scoped, claims), theirs)).status, 404);
        assert.equal((await route('fnPythonComponent', store, poolIdentity(scoped, claims), mine)).status, 404);
      }
    }
    const foreignWorkspace = poolIdentity(scoped, { workspaceId: other.record.workspace_id, workspaceIds: [other.record.workspace_id] });
    assert.equal((await route('fnPythonComponents', store, foreignWorkspace)).status, 404);
    const foreignTenant = await route('fnPythonComponents', store, poolIdentity(scoped, { tenantId: other.record.tenant_id }));
    assert.deepEqual(JSON.parse(foreignTenant.body).components, []);
  }
});
