import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { seedAlphaProof, runAlphaProof } from '../../scripts/lib/alpha-proof.mjs';
import { jsonClient, main } from '../../scripts/alpha-proof.mjs';
import { requiredSteps } from '../support/python-alpha-evidence.mjs';

const digest = `sha256:${'a'.repeat(64)}`;
function report() {
  const activation = (backend, generation) => ({ functionId: 'function-id', activationId: `activation-${generation}`,
    backend, generation, status: 'success', result: { ok: true } });
  return { commit: 'a'.repeat(40), time: new Date().toISOString(), tenantId: 'tenant', workspaceId: 'functions', namedWorkspaceId: 'dry-run',
    steps: Object.fromEntries(requiredSteps.map(name => [name, 'passed'])), functions: [{ workload: 'json-transform',
      expected: { ok: true }, before: activation('knative', 1), after: activation('native', 2),
      sourceDigest: digest, artifactDigest: digest, revisionId: 'revision' }], namedFunctions: [{ functionId: 'named', result: 'pass' }] };
}
function harness() {
  const maps = new Map(), values = new Map(), collections = new Map(), writes = [], output = [];
  const secrets = [randomBytes(32).toString('hex')];
  let sequence = 0;
  const api = async (path, method = 'GET', body) => {
    if (path.endsWith('/credential-issuance')) return { clientId: 'client', clientSecret: secrets[0], tokenEndpoint: 'https://issuer.example' };
    if (method === 'GET') return { items: structuredClone(collections.get(path) ?? []) };
    if (body.alphaProofInvoker) {
      const existing = (collections.get(path) ?? []).find(sa => sa.displayName === 'alpha-proof-invoker');
      if (existing) return existing;
    }
    const { clientSecret: _secret, ...safeBody } = body;
    const value = { ...safeBody, ...(body.alphaProofInvoker ? { displayName: 'alpha-proof-invoker' } : {}), tenantId: `tenant-${++sequence}`, workspaceId: `workspace-${sequence}`,
      serviceAccountId: `sa-${sequence}`, resourceId: `function-${sequence}` };
    const collectionPath = path === '/v1/functions/actions' ? `/v1/functions/workspaces/${body.workspaceId}/actions` : path;
    collections.set(collectionPath, [...collections.get(collectionPath) ?? [], value]);
    writes.push(path);
    return value;
  };
  const bao = { get: async path => values.get(path), create: async (path, value) => {
    assert.equal(values.has(path), false); values.set(path, value); writes.push(path);
    if (value.password) secrets.push(value.password);
  } };
  const kube = { getConfigMap: async name => maps.get(name), createConfigMap: async (name, data) => {
    assert.equal(maps.has(name), false); maps.set(name, { data }); writes.push(name);
  } };
  return { api, bao, kube, maps, values, writes, output, secrets, log: text => output.push(text), failure: text => output.push(text) };
}
const seedConfig = { invokerSecret: randomBytes(32).toString('hex'), scope: 'falcone-staging', baoPath: 'secret/data/alpha', idsConfigMap: 'alpha-ids' };
const runConfig = { scope: 'falcone-staging', journey: 'python-functions', commit: 'a'.repeat(40), imageDigest: digest,
  runId: 'run-1', evidenceConfigMap: 'evidence-run-1' };

test('seed reuses every tenant, workspace, credential and function without a second write', async () => {
  const h = harness();
  const first = await seedAlphaProof(seedConfig, h);
  const writes = [...h.writes];
  const second = await seedAlphaProof(seedConfig, h);
  assert.deepEqual(second, first);
  assert.deepEqual(h.writes, writes);
  assert.equal(h.output.filter(line => line.startsWith('created')).length, 19);
  const visible = JSON.stringify([...h.maps]) + h.output.join('');
  for (const secret of [...h.secrets, seedConfig.invokerSecret]) assert.equal(visible.includes(secret), false);
  const ids = JSON.parse(first['ids.json']);
  assert.notEqual(ids.workspaceId, ids.flowsWorkspaceId);
  assert.notEqual(ids.workspaceId, ids.namedWorkspaceId);
  assert.equal(ids.allowList.length, 2);
});

test('missing and production scopes refuse before accessing any dependency', async () => {
  for (const scope of [undefined, 'production', 'prod', 'staging']) {
    await assert.rejects(seedAlphaProof({ scope }, {}), /ALPHA_PROOF_SCOPE_REFUSED/);
    await assert.rejects(runAlphaProof({ scope }, {}), /ALPHA_PROOF_SCOPE_REFUSED/);
    await assert.rejects(main(['seed'], { ALPHA_PROOF_SCOPE: scope }), /ALPHA_PROOF_SCOPE_REFUSED/);
  }
  assert.throws(() => execFileSync(process.execPath, ['scripts/alpha-proof.mjs', 'run', 'flows'], {
    env: { ...process.env, ALPHA_PROOF_SCOPE: 'falcone-staging', FLOWS_NATIVE_ALPHA: 'false' }, encoding: 'utf8', stdio: 'pipe',
  }), error => {
    assert.match(error.stderr.toString(), /ALPHA_NOT_ENABLED/);
    assert.equal(error.stdout.toString(), '');
    return true;
  });
});

test('unknown journey is refused by name', async () => {
  for (const [journey, code] of [['unknown', 'UNKNOWN_JOURNEY']]) {
    await assert.rejects(runAlphaProof({ ...runConfig, journey }, {}), new RegExp(code));
    await assert.rejects(main(['run', journey], { ALPHA_PROOF_SCOPE: 'falcone-staging' }), new RegExp(code));
  }
});

test('evidence log and ConfigMap bytes match and exclude outputs and credentials', async () => {
  const h = harness(); const data = report();
  data.functions[0].before.result = data.functions[0].after.result = data.functions[0].expected = h.secrets[0];
  data.namedFunctions[0] = { functionId: 'named', result: 'refused', codes: [h.secrets[0], 'CURRENT_SOURCE_COMPONENT_MISSING'] };
  const text = await runAlphaProof({ ...runConfig, secrets: h.secrets }, { ...h, journey: async () => data });
  assert.equal(h.output.join(''), text);
  assert.equal(h.maps.get(runConfig.evidenceConfigMap).data['evidence.json'], text);
  const evidence = JSON.parse(text);
  for (const field of ['commit', 'imageDigest', 'time', 'runId', 'tenantId', 'workspaceId']) assert.ok(evidence[field]);
  assert.equal(text.includes(h.secrets[0]), false);
  assert.deepEqual(evidence.namedFunctions[0].codes, ['UNREPORTED_DIAGNOSTIC', 'CURRENT_SOURCE_COMPONENT_MISSING']);
  await assert.rejects(runAlphaProof(runConfig, { ...h, journey: async () => data }), /ALREADY_EXISTS/);
});

test('failed or skipped steps never store evidence and first failure survives cleanup', async () => {
  for (const step of requiredSteps) {
    for (const status of ['skipped', 'failed', undefined]) {
      const h = harness(), data = report(); data.steps[step] = status;
      await assert.rejects(runAlphaProof(runConfig, { ...h, journey: async () => data }), /ALPHA_PROOF_FAILED/);
      assert.equal(h.maps.size, 0);
      assert.equal(h.output.join(''), `ALPHA_PROOF_FAILED:${step}\n`);
    }
  }
  const h = harness();
  await assert.rejects(runAlphaProof(runConfig, { ...h, journey: async (onStep, onFailure) => {
    onStep('native'); onFailure(); onStep('move-back'); throw new Error(h.secrets[0]);
  } }), /ALPHA_PROOF_FAILED/);
  assert.equal(h.output.join(''), 'ALPHA_PROOF_FAILED:native\n');
  assert.equal(h.maps.size, 0);
});

test('credential contamination of evidence is refused before logging or storing', async () => {
  const h = harness(), data = report(); data.tenantId = h.secrets[0];
  await assert.rejects(runAlphaProof({ ...runConfig, secrets: h.secrets }, { ...h, journey: async () => data }), /ALPHA_PROOF_FAILED/);
  assert.equal(h.maps.size, 0);
  assert.equal(h.output.join('').includes(h.secrets[0]), false);
});

test('HTTP clients omit response bodies and transport errors and prohibit credential redirects', async () => {
  const secret = randomBytes(32).toString('hex');
  const api = jsonClient('https://staging.example', {}, async (_url, options) => {
    assert.equal(options.redirect, 'error'); throw new Error(secret);
  });
  await assert.rejects(api('/'), error => !error.message.includes(secret));
  const rejected = jsonClient('https://staging.example', {}, async () => ({ status: 500, ok: false, text: () => secret }));
  await assert.rejects(rejected('/'), error => !error.message.includes(secret));
  assert.throws(() => jsonClient('http://staging.example', {}), /HTTPS_REQUIRED/);
});

test('in-memory orchestration creates no local evidence and reports the original step', async () => {
  const { runPythonAlphaJourney } = await import('../support/python-alpha-journey.mjs');
  const data = report(), steps = [];
  const driver = { preflight: async () => {}, workloads: async () => [{ name: 'json-transform', input: {}, expected: { ok: true } }],
    deploySource: async () => ({ functionId: 'function-id', sourceDigest: digest }),
    deployComponent: async () => ({ artifactDigest: digest, revisionId: 'revision' }),
    move: async () => {}, namedDryRun: async () => data.namedFunctions, smoke: async () => {},
  };
  let moves = 0;
  driver.moveBack = async () => { moves++; };
  let invocations = 0;
  driver.invoke = async () => ++invocations === 1 ? data.functions[0].before : data.functions[0].after;
  const result = await runPythonAlphaJourney({ ...data }, driver, { inMemory: true, onStep: name => steps.push(name) });
  assert.equal(result.steps['move-back'], 'passed');
  assert.equal(moves, 2);
  assert.deepEqual(steps, requiredSteps);
});

test('seed command wires mounted credentials to HTTP APIs and never emits them', async () => {
  const h = harness(); h.kube.namespace = 'in-falcone-staging';
  const password = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex'), baoToken = randomBytes(32).toString('hex');
  const env = { ALPHA_PROOF_SCOPE: 'falcone-staging', ALPHA_PROOF_IDS_CONFIGMAP: 'ids',
    FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE: '/mounted/platform',
    ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE: '/mounted/invoker', ALPHA_PROOF_BAO_URL: 'https://bao.example', ALPHA_PROOF_BAO_TOKEN_FILE: '/mounted/bao', ALPHA_PROOF_BAO_PATH: 'secret/data/alpha' };
  const services = { log: h.log, createKubernetesApi: async () => h.kube,
    readFile: async path => path === '/mounted/invoker' ? seedConfig.invokerSecret : path === '/mounted/platform' ? JSON.stringify({ username: 'admin', password }) : baoToken,
    fetch: async (url, options) => {
      const target = new URL(url), body = options.body && JSON.parse(options.body);
      let value;
      if (target.host === 'bao.example') {
        assert.equal(options.headers['X-Vault-Token'], baoToken);
        const path = target.pathname.slice('/v1/'.length);
        if (options.method === 'POST') { assert.equal(body.options.cas, 0); await h.bao.create(path, body.data); value = {}; }
        else { const data = await h.bao.get(path); value = data ? { data: { data } } : null; }
      } else if (target.pathname === '/v1/auth/login-sessions') {
        assert.equal(body.password, password); value = { tokenSet: { accessToken: token } };
      } else {
        assert.equal(options.headers.authorization, `Bearer ${token}`);
        value = await h.api(target.pathname + target.search, options.method, body);
      }
      return { status: value === null ? 404 : 200, ok: true, json: async () => value };
    } };
  await main(['seed'], env, services);
  const writes = [...h.writes];
  await main(['seed'], env, services);
  assert.deepEqual(h.writes, writes);
  for (const secret of [password, token, baoToken, ...h.secrets]) {
    assert.equal((h.output.join('') + JSON.stringify([...h.maps])).includes(secret), false);
  }
});

test('runner command consumes ids and mounted credentials and publishes only safe evidence', async () => {
  const h = harness(); h.kube.namespace = 'in-falcone-staging';
  const data = report(), accessToken = randomBytes(32).toString('hex');
  const ids = { tenantId: data.tenantId, workspaceId: data.workspaceId, namedWorkspaceId: data.namedWorkspaceId,
    functions: [{ workload: 'json-transform', functionId: 'function-id' }], namedFunctionIds: ['named'], allowList: ['function-id', 'named'] };
  h.maps.set('ids', { data: { 'ids.json': JSON.stringify(ids) } });
  const credential = { clientId: 'operator-client', clientSecret: h.secrets[0], tokenEndpoint: 'https://issuer.example/token' };
  const files = { '/settings': JSON.stringify({ functions: [{ workload: 'json-transform', componentPath: '/artifact', payloadPath: '/payload' }],
    smoke: { function: ['live-function'], workflow: ['live-workflow'] } }),
  '/credentials': JSON.stringify({ functions: credential, 'dry-run': credential }),
  '/database': `postgres://db:${h.secrets[0]}@database.example/falcone` };
  const env = { ALPHA_PROOF_SCOPE: 'falcone-staging', FLOWS_NATIVE_ALPHA: 'true', ALPHA_PROOF_IDS_CONFIGMAP: 'ids',
    FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_SETTINGS_FILE: '/settings',
    ALPHA_PROOF_CREDENTIALS_FILE: '/credentials', ALPHA_PROOF_DATABASE_URL_FILE: '/database',
    ALPHA_PROOF_COMMIT: runConfig.commit, ALPHA_PROOF_IMAGE_DIGEST: digest, ALPHA_PROOF_RUN_ID: 'run-1', ALPHA_PROOF_EVIDENCE_CONFIGMAP: 'evidence' };
  await main(['run', 'python-functions'], env, { log: h.log, failure: h.failure, createKubernetesApi: async () => h.kube,
    readFile: async path => files[path], fetch: async (url, options) => {
      assert.equal(url, credential.tokenEndpoint);
      assert.equal(options.body.get('client_secret'), h.secrets[0]);
      assert.equal(options.redirect, 'error');
      return { ok: true, json: async () => ({ access_token: accessToken }) };
    }, runStaging: async (config, runEnv, options) => {
      assert.equal(config.functions[0].functionId, 'function-id');
      assert.equal(config.functions[0].componentPath, '/artifact');
      assert.equal(runEnv.FUNCTIONS_MIGRATION_OPERATOR_TOKEN, accessToken);
      assert.equal(runEnv.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST, 'function-id,named');
      assert.equal(runEnv.ALPHA_PROOF_TENANT_ID, data.tenantId);
      assert.equal(runEnv.ALPHA_PROOF_WORKSPACE_ID, data.workspaceId);
      assert.equal(runEnv.ALPHA_PROOF_FUNCTION_IDS, 'function-id');
      assert.equal(options.inMemory, true);
      assert.equal(await options.operatorToken('functions'), accessToken);
      return data;
    } });
  assert.equal(h.output.join(''), h.maps.get('evidence').data['evidence.json']);
  for (const secret of [accessToken, h.secrets[0]]) assert.equal(h.output.join('').includes(secret), false);
});


test('exported command sanitizes credential-file failures for TAP callers', async () => {
  const secret = randomBytes(32).toString('hex');
  await assert.rejects(main(['seed'], { ALPHA_PROOF_SCOPE: 'falcone-staging', ALPHA_PROOF_IDS_CONFIGMAP: 'ids',
    FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE: '/mounted/platform' }, {
    createKubernetesApi: async () => ({ namespace: 'in-falcone-staging' }),
    readFile: async () => { throw new Error(secret); },
  }), error => error.message === 'ALPHA_PROOF_COMMAND_FAILED' && !error.message.includes(secret));
});

test('seed refuses a missing or malformed invoker secret before any mutation', async () => {
  for (const invokerSecret of [undefined, randomBytes(32).toString('hex') + '\n', randomBytes(31).toString('hex')]) {
    const h = harness();
    await assert.rejects(seedAlphaProof({ ...seedConfig, invokerSecret }, h), /ALPHA_PROOF_INVOKER_SECRET_REQUIRED/);
    assert.deepEqual(h.writes, []);
  }
});

test('flows runner uses mounted workspace credentials and records only complete evidence', async () => {
  const h = harness(); h.kube.namespace = 'in-falcone-staging';
  h.maps.set('ids', { data: { 'ids.json': JSON.stringify({ tenantId: 'tenant', flowsWorkspaceId: 'flows',
    functions: [], namedFunctionIds: [], allowList: [] }) } });
  const credential = { clientId: 'client', clientSecret: h.secrets[0], tokenEndpoint: 'https://issuer.example/token' };
  const files = { '/settings': JSON.stringify({ flows: { nativeFlowId: 'native', refusedFlowId: 'control', functionId: 'function' } }),
    '/credentials': JSON.stringify({ flows: credential, 'flows-test': credential }), '/database': 'postgres://db:password@database/falcone' };
  const env = { ALPHA_PROOF_SCOPE: 'falcone-staging', FLOWS_NATIVE_ALPHA: 'true', ALPHA_PROOF_IDS_CONFIGMAP: 'ids',
    FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_SETTINGS_FILE: '/settings',
    ALPHA_PROOF_CREDENTIALS_FILE: '/credentials', ALPHA_PROOF_DATABASE_URL_FILE: '/database',
    ALPHA_PROOF_COMMIT: runConfig.commit, ALPHA_PROOF_IMAGE_DIGEST: digest, ALPHA_PROOF_RUN_ID: 'run-1', ALPHA_PROOF_EVIDENCE_CONFIGMAP: 'evidence' };
  const { requiredSteps: flowSteps } = await import('../support/flow-alpha-evidence.mjs');
  const data = { commit: runConfig.commit, time: new Date().toISOString(), tenantId: 'tenant', workspaceId: 'flows', cohortVersion: 1,
    steps: Object.fromEntries(flowSteps.map(step => [step, 'passed'])), activationId: 'activation',
    native: { executionId: 'native', runId: 'engine', backend: 'native', status: 'Completed' },
    temporal: { executionId: 'control', runId: 'temporal', backend: 'temporal', status: 'Completed' } };
  const services = { log: h.log, failure: h.failure, createKubernetesApi: async () => h.kube,
    readFile: async path => files[path], fetch: async () => ({ ok: true, json: async () => ({ access_token: h.secrets[0] }) }),
    runFlowStaging: async (config, runEnv, options) => {
      assert.equal(config.workspaceId, 'flows'); assert.equal(config.nativeFlowId, 'native');
      assert.equal(config.commit, runConfig.commit); assert.equal(options.inMemory, true);
      assert.equal(runEnv.FLOW_ALPHA_OPERATOR_TOKEN, h.secrets[0]);
      assert.equal(runEnv.FLOW_ALPHA_API_TOKEN, h.secrets[0]);
      return data;
    } };
  await main(['run', 'flows'], env, services);
  assert.equal(h.output.join(''), h.maps.get('evidence').data['evidence.json']);
  assert.equal(h.output.join('').includes(h.secrets[0]), false);
  for (const step of flowSteps) {
    h.maps.delete('evidence'); data.steps[step] = 'skipped';
    await assert.rejects(main(['run', 'flows'], env, services), /ALPHA_PROOF_FAILED/);
    assert.equal(h.maps.has('evidence'), false); data.steps[step] = 'passed';
  }
});

test('flows runner reports a disabled switch before accessing mounts or APIs', async () => {
  await assert.rejects(main(['run', 'flows'], { ALPHA_PROOF_SCOPE: 'falcone-staging', FLOWS_NATIVE_ALPHA: 'false' }), /ALPHA_NOT_ENABLED/);
});
