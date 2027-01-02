import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deployPythonComponent, fetchPythonComponent, PYTHON_COMPONENT_LIMIT, PYTHON_DEPLOY_BODY_LIMIT } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { startMetricsServer } from './helpers/control-plane-metrics-server.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { scope, source, clock, env, worker, fixture, memoryObjects, hash, readSigningKey } from '../support/python-component.mjs';

for (const [name, mutate, code] of [
  ['production', (p, o) => { o.env.FUNCTIONS_INSTALLATION_SCOPE = 'production'; }, 'PYTHON_ALPHA_REFUSED'],
  ['unknown scope', (p, o) => { delete o.env.FUNCTIONS_INSTALLATION_SCOPE; }, 'PYTHON_ALPHA_REFUSED'],
  ['switch off', (p, o) => { o.env.FUNCTIONS_NATIVE_ALPHA = 'false'; }, 'PYTHON_ALPHA_REFUSED'],
  ['not allowlisted', (p, o) => { o.env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST = ''; }, 'FUNCTION_NOT_ALLOWLISTED'],
  ['before allowance start', (p, o) => { o.clock = () => new Date('2026-12-22'); }, 'PYTHON_ALPHA_REFUSED'],
  ['invalid component header', p => { const bytes = Buffer.from('not a component'); p.componentBase64 = bytes.toString('base64'); p.artifactDigest = hash(bytes); }, 'INVALID_COMPONENT'],
  ['wrong profile', p => { p.profile = 'javascript'; }, 'WRONG_PROFILE'],
  ['wrong component profile', p => { p.manifest.languageProfile.name = 'javascript'; }, 'WRONG_PROFILE'],
  ['wrong profile version', p => { p.manifest.languageProfile.version = '1'; }, 'WRONG_PROFILE'],
  ['non-wasm', p => { p.runtimeMode = 'oci'; }, 'WRONG_PROFILE'],
  ['missing compiler pin', p => { delete p.build.compilerImage; }, 'COMPILER_DIGEST_MISMATCH'],
  ['mismatched compiler', p => { p.build.compilerImage += '0'; }, 'COMPILER_DIGEST_MISMATCH'],
  ['wrong toolchain', p => { p.build.cpython = '3.14'; }, 'TOOLCHAIN_MISMATCH'],
  ['digest mismatch', p => { p.artifactDigest = hash('wrong'); }, 'COMPONENT_DIGEST_MISMATCH'],
  ['missing grant', p => { p.manifest.grants.pop(); }, 'HOST_GRANT_REQUIRED'],
  ['invalid grant', p => { p.manifest.grants[0].scope.prefixes = []; }, 'INVALID_RUNTIME_MANIFEST'],
  ['bad runtime digest', p => { p.manifest.artifactDigest = hash('wrong'); }, 'RUNTIME_DIGEST_MISMATCH'],
  ['over size limit', p => { p.componentBase64 = Buffer.alloc(PYTHON_COMPONENT_LIMIT + 1).toString('base64'); }, 'COMPONENT_TOO_LARGE'],
  ['stale source', p => { p.sourceDigest = hash('old'); }, 'STALE_SOURCE_DIGEST'],
]) test(`Python prebuilt refuses ${name} without writes`, async () => {
  const input = fixture();
  const objects = memoryObjects();
  const options = { env: { ...env }, clock, objects, readSigningKey };
  mutate(input, options);
  const db = { query: async sql => {
    assert.match(sql, /^SELECT source_code/);
    return { rows: [{ source_code: source, runtime: 'python:3.12', entrypoint: 'handle' }] };
  } };
  await assert.rejects(deployPythonComponent(db, scope, input, options), error => {
    assert.equal(error.code, code);
    if (code === 'COMPONENT_TOO_LARGE') assert.match(error.message, new RegExp(String(PYTHON_COMPONENT_LIMIT)));
    return true;
  });
  assert.equal(objects.entries.size, 0);
});

for (const identity of [null, { ...worker, isServiceAccount: false }, { ...worker, sub: 'other' },
  { ...worker, tenantId: 'other' }, { ...worker, workspaceId: 'other' }]) test(`worker artifact fetch rejects unverified or foreign scope ${JSON.stringify(identity)}`, async () => {
  const db = { query: () => { throw new Error('query before authentication'); } };
  await assert.rejects(fetchPythonComponent(db, identity, scope, fixture().artifactDigest, { env, clock }), { code: 'ARTIFACT_NOT_FOUND' });
});

test('alpha download route is inert when disabled and rejects ordinary identities before I/O', async () => {
  for (const configuration of [{}, env]) {
    let status;
    await FN_HANDLERS.fnPythonComponent({ env: configuration, identity: { tenantId: 'tenant' } }, {
      writeHead: value => { status = value; }, end() {},
    });
    assert.equal(status, 404);
  }
});


for (const [mode, profile] of [['oci', 'python'], ['wasm', 'javascript']]) test(`worker fetch refuses stored ${mode}/${profile} revisions`, async () => {
  const db = { query: async () => ({ rows: [{ record: { runtime_mode: mode, profile }, runtime_manifest: fixture().manifest }] }) };
  const objects = { get() { throw new Error('fetch before revision authorization'); } };
  await assert.rejects(fetchPythonComponent(db, worker, scope, fixture().artifactDigest, { env, clock, objects, readSigningKey }), { code: 'ARTIFACT_NOT_FOUND' });
});


test('alpha HTTP deploy accepts a measured component envelope and names its request limit on overflow', async () => {
  const previous = process.env.FUNCTIONS_NATIVE_ALPHA;
  process.env.FUNCTIONS_NATIVE_ALPHA = 'true';
  try {
    let calls = 0;
    const server = await startMetricsServer({ localHandlers: { fnDeploy: async ctx => {
      calls++;
      return { statusCode: 200, body: { length: ctx.body.prebuiltComponent.componentBase64.length } };
    } } });
    const bearer = server.token();
    const body = { actionName: 'example', prebuiltComponent: fixture(Buffer.alloc(18361759)) };
    const accepted = await server.request('/v1/functions/actions/python-fn', { method: 'PATCH', bearer, body });
    assert.equal(accepted.status, 200, accepted.body);
    assert.equal(calls, 1);
    const rejected = await server.request('/v1/functions/actions/python-fn', { method: 'PATCH', bearer,
      body: { padding: 'x'.repeat(PYTHON_DEPLOY_BODY_LIMIT) } });
    assert.equal(rejected.status, 413);
    assert.match(JSON.parse(rejected.body).message, new RegExp(String(PYTHON_DEPLOY_BODY_LIMIT)));
    assert.equal(calls, 1);
  } finally {
    if (previous === undefined) delete process.env.FUNCTIONS_NATIVE_ALPHA;
    else process.env.FUNCTIONS_NATIVE_ALPHA = previous;
  }
});

for (const kind of ['absent', 'unreadable', 'malformed', 'wrong algorithm']) test(`operator signing key ${kind} refuses without writes or key disclosure`, async () => {
  const options = { env: { ...env }, clock, objects: memoryObjects(), readSigningKey };
  const sensitive = (await readSigningKey()).toString().trim().split('\n')[1];
  if (kind === 'absent') delete options.env.FUNCTIONS_NATIVE_SIGNING_KEY_PATH;
  if (kind === 'unreadable') options.readSigningKey = async () => { throw new Error(sensitive); };
  if (kind === 'malformed') options.readSigningKey = async () => sensitive;
  if (kind === 'wrong algorithm') {
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    options.readSigningKey = async () => privateKey.export({ type: 'pkcs8', format: 'pem' });
  }
  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args);
  try {
    await assert.rejects(deployPythonComponent({ query() { assert.fail('database accessed'); } }, scope, fixture(), options), error => {
      assert.equal(error.code, 'SIGNING_KEY_INVALID');
      assert.match(error.message, /FUNCTIONS_NATIVE_SIGNING_KEY_PATH/);
      assert.equal(JSON.stringify(error).includes(sensitive), false);
      assert.equal(error.message.includes(sensitive), false);
      return true;
    });
    assert.equal(options.objects.entries.size, 0);
    assert.equal(JSON.stringify(logs).includes(sensitive), false);
  } finally { console.error = original; }
});

for (const configuration of [
  { ...env, FUNCTIONS_INSTALLATION_SCOPE: 'production' },
  { ...env, FUNCTIONS_INSTALLATION_SCOPE: undefined },
  { ...env, FUNCTIONS_NATIVE_ALPHA: 'false' },
]) test(`alpha gate refuses before reading signing settings: ${configuration.FUNCTIONS_INSTALLATION_SCOPE}/${configuration.FUNCTIONS_NATIVE_ALPHA}`, async () => {
  for (const setting of ['FUNCTIONS_NATIVE_SIGNING_KEY_PATH', 'FUNCTIONS_NATIVE_SIGNING_KEY_ID', 'FUNCTIONS_NATIVE_SIGNING_BUILDER']) {
    Object.defineProperty(configuration, setting, { get() { assert.fail('signing setting read'); }, configurable: true });
  }
  await assert.rejects(deployPythonComponent({ query() { assert.fail('database accessed'); } }, scope, fixture(), {
    env: configuration, clock, readSigningKey() { assert.fail('key read'); },
  }), { code: 'PYTHON_ALPHA_REFUSED' });
});

test('fetcher downloads component and signature only with exact verified staging scope', async () => {
  const f = fixture();
  const identity = { isServiceAccount: true, trustKind: 'platform', clientId: 'sa-alpha-proof-fetcher-workspace',
    tenantId: 'tenant', workspaceId: 'workspace', workspaceIds: ['workspace'] };
  const staging = { ...env, ALPHA_PROOF_SCOPE: 'falcone-staging' };
  const db = { query: async () => ({ rows: [{ record: { runtime_mode: 'wasm', profile: 'python', artifact_digest: f.artifactDigest }, runtime_manifest: f.manifest }] }) };
  const objects = { get: async key => key.endsWith('.signature.json') ? Buffer.from('signature') : Buffer.from(f.componentBase64, 'base64') };
  for (const suffix of ['', '.signature.json']) {
    const actual = await fetchPythonComponent(db, identity, scope, f.artifactDigest + suffix, { env: staging, clock, objects });
    assert.ok(actual.length > 0);
    for (const change of [i => { i.clientId = 'prefix-' + i.clientId; }, i => { i.clientId += '-suffix'; },
      i => { i.clientId = 'sa-other'; }, i => { i.tenantId = 'foreign'; }, i => { i.workspaceId = 'foreign'; },
      i => { i.invalidWorkspaceBinding = true; }, i => { i.workspaceIds.push('foreign'); },
      i => { i.trustKind = 'tenant'; }, i => { i.isServiceAccount = false; }]) {
      const altered = structuredClone(identity); change(altered);
      await assert.rejects(fetchPythonComponent(db, altered, scope, f.artifactDigest + suffix, { env: staging, clock, objects }));
    }
    for (const setting of ['FUNCTIONS_NATIVE_ALPHA', 'FUNCTIONS_INSTALLATION_SCOPE', 'ALPHA_PROOF_SCOPE']) {
      await assert.rejects(fetchPythonComponent(db, identity, scope, f.artifactDigest + suffix, { env: { ...staging, [setting]: '' }, clock, objects }));
    }
  }
});

test('HTTP component route applies fetcher identity checks to component and signature', async () => {
  const f = fixture();
  const base = { env: { ...env, ALPHA_PROOF_SCOPE: 'falcone-staging' }, pythonAlphaClock: clock,
    identity: { isServiceAccount: true, trustKind: 'platform', clientId: 'sa-alpha-proof-fetcher-workspace',
      tenantId: 'tenant', workspaceId: 'workspace', workspaceIds: ['workspace'] },
    pool: { query: async (_sql, args) => ({ rows: args[0] === 'tenant' && args[1] === 'workspace'
      ? [{ record: { runtime_mode: 'wasm', profile: 'python', artifact_digest: f.artifactDigest }, runtime_manifest: f.manifest }] : [] }) },
    pythonComponentObjects: { get: async key => key.endsWith('.signature.json') ? Buffer.from('signature') : Buffer.from(f.componentBase64, 'base64') } };
  for (const suffix of ['', '.signature.json']) {
    const request = async ctx => {
      let status;
      await FN_HANDLERS.fnPythonComponent({ ...ctx, params: { actionId: scope.function_id, digest: f.artifactDigest + suffix } },
        { writeHead: value => { status = value; }, end() {} });
      return status;
    };
    assert.equal(await request(base), 200);
    for (const change of [ctx => { ctx.identity.clientId = 'prefix-' + ctx.identity.clientId; },
      ctx => { ctx.identity.clientId += '-suffix'; }, ctx => { ctx.identity.tenantId = 'foreign'; },
      ctx => { ctx.identity.workspaceId = 'foreign'; }, ctx => { ctx.identity.invalidWorkspaceBinding = true; },
      ctx => { ctx.identity.workspaceIds.push('foreign'); }, ctx => { delete ctx.env.ALPHA_PROOF_SCOPE; },
      ctx => { ctx.env.FUNCTIONS_NATIVE_ALPHA = 'false'; }, ctx => { ctx.env.FUNCTIONS_INSTALLATION_SCOPE = 'production'; }]) {
      const ctx = { ...base, identity: structuredClone(base.identity), env: { ...base.env } }; change(ctx);
      assert.equal(await request(ctx), 404);
    }
  }
});


test('component deploy admission rereads the ids allow-list without a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deploy-ids-'));
  const settings = { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '', FUNCTIONS_NATIVE_ALPHA_IDS_FILE: join(dir, 'ids.json') };
  const deploy = () => deployPythonComponent(null, scope, {}, { env: settings, clock });
  try {
    await assert.rejects(deploy(), { code: 'FUNCTION_NOT_ALLOWLISTED' });
    await writeFile(settings.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, JSON.stringify({ allowList: [scope.function_id] }));
    await assert.rejects(deploy(), { code: 'WRONG_PROFILE' });
    await writeFile(settings.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, '{}');
    await assert.rejects(deploy(), { code: 'FUNCTION_NOT_ALLOWLISTED' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const date of ['2027-02-01T00:00:00Z', '2030-01-01']) test(`Python admits components on ${date}`, async () => {
  await assert.rejects(deployPythonComponent({}, scope, fixture(), { env: { ...env, FUNCTIONS_NATIVE_SIGNING_KEY_PATH: '' },
    clock: () => new Date(date) }), { code: 'SIGNING_KEY_INVALID' });
});
