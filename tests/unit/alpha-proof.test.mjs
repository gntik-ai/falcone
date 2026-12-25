import { runPythonAlphaProof } from '../../scripts/lib/python-alpha-proof.mjs';
import { recordedComponent } from '../support/alpha-proof-oci.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { seedAlphaProof, runAlphaProof } from '../../scripts/lib/alpha-proof.mjs';
import { jsonClient, main, resolveFlowIds } from '../../scripts/alpha-proof.mjs';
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
  const components = new Map();
  const installation = { temporalEnabled: false };
  const api = async (path, method = 'GET', body) => {
    if (path.endsWith('/schedules')) {
      if (installation.temporalEnabled) return { items: [] };
      throw new Error('ALPHA_PROOF_API_FAILED:501:/v1/flows:FLOW_SCHEDULING_DISABLED');
    }
    if (path.endsWith('/credential-issuance')) return { clientId: 'client', clientSecret: secrets[0], tokenEndpoint: 'https://issuer.example' };
    if (body?.prebuiltComponent) {
      assert.equal(body.actionName, 'json-transform');
      if (!components.has(path)) { components.set(path, body.prebuiltComponent); writes.push(path); }
      else assert.deepEqual(components.get(path), body.prebuiltComponent);
      return { revisionId: 'python-revision' };
    }
    const versionMatch = path.match(/^(.*\/flows\/[^/]+)\/versions(?:\/(\d+))?$/);
    if (versionMatch) {
      const [, base, version] = versionMatch;
      if (method === 'GET' && version) return structuredClone((collections.get(`${base}/versions`) ?? []).find(row => row.version === Number(version)));
      if (method === 'POST') {
        const flow = [...collections.values()].flat().find(row => row.flowId === base.split('/').at(-1) && row.name);
        const rows = collections.get(path) ?? [];
        const row = { version: rows.length + 1, definition: structuredClone(flow.definition) };
        collections.set(path, [...rows, row]); writes.push(path); return row;
      }
    }
    if (method === 'PATCH' && path.includes('/flows/')) {
      const flow = [...collections.values()].flat().find(row => row.flowId === path.split('/').at(-1) && row.name);
      Object.assign(flow, body); writes.push(path); return flow;
    }
    if (method === 'GET') return { items: structuredClone(collections.get(path) ?? []) };
    if (body.alphaProofOperator || body.alphaProofInvoker || body.alphaProofFetcher) {
      const existing = (collections.get(path) ?? []).find(sa => sa.displayName === (body.alphaProofFetcher ? 'alpha-proof-fetcher' : body.alphaProofInvoker ? 'alpha-proof-invoker' : 'alpha-proof-operator'));
      if (existing) return existing;
    }
    const { clientSecret: _secret, ...safeBody } = body;
    const value = { ...safeBody, ...(body.alphaProofFetcher ? { displayName: 'alpha-proof-fetcher' } : body.alphaProofInvoker ? { displayName: 'alpha-proof-invoker' } : {}), tenantId: `tenant-${++sequence}`, workspaceId: `workspace-${sequence}`,
      serviceAccountId: `sa-${sequence}`, resourceId: `function-${sequence}`, flowId: `flow-${sequence}` };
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
  }, replaceConfigMap: async (name, data) => { assert.equal(maps.has(name), true); maps.set(name, { data }); } };
  return { installation, wait: async () => {}, api, workspaceApi: () => (...args) => api(...args), bao, kube, maps, values, writes, output, secrets, log: text => output.push(text), failure: text => output.push(text) };
}
const oci = recordedComponent();
const seedConfig = { fetcherSecret: randomBytes(32).toString('hex'), componentDigest: oci.digest, componentRequest: oci.request, invokerSecret: randomBytes(32).toString('hex'), scope: 'falcone-staging', baoPath: 'secret/data/alpha', idsConfigMap: 'alpha-ids' };
const runConfig = { scope: 'falcone-staging', journey: 'python-functions', commit: 'a'.repeat(40), imageDigest: digest,
  runId: 'run-1', evidenceConfigMap: 'evidence-run-1' };

test('seed reuses every tenant, workspace, credential and function without a second write', async () => {
  const h = harness();
  await seedAlphaProof(seedConfig, h);
  const first = h.maps.get(seedConfig.idsConfigMap).data;
  const writes = [...h.writes];
  await seedAlphaProof(seedConfig, h);
  const second = h.maps.get(seedConfig.idsConfigMap).data;
  assert.deepEqual(second, first);
  assert.deepEqual(h.writes, writes);
  assert.equal(h.output.filter(line => line.startsWith('created')).length, 17);
  const visible = JSON.stringify([...h.maps]) + h.output.join('');
  for (const secret of [...h.secrets, seedConfig.invokerSecret, seedConfig.fetcherSecret]) assert.equal(visible.includes(secret), false);
  const ids = JSON.parse(first['ids.json']);
  assert.equal(ids.workspaceId, ids.flowsWorkspaceId);
  assert.notEqual(ids.workspaceId, ids.namedWorkspaceId);
  assert.equal(ids.allowList.length, 2);
  assert.equal(h.writes.filter(path => path === `/v1/functions/actions/${ids.functions[0].functionId}`).length, 1);
});

test('seed waits for allow-list propagation and reuses the component without another write', async () => {
  const h = harness();
  h.installation.temporalEnabled = true;
  let attempts = 0;
  const waits = [];
  const api = async (path, method, body) => {
    if (body?.prebuiltComponent && ++attempts === 1) {
      assert.ok(h.maps.has(seedConfig.idsConfigMap));
      throw Object.assign(new Error('ALPHA_PROOF_API_FAILED'), { code: 'FUNCTION_NOT_ALLOWLISTED' });
    }
    return h.api(path, method, body);
  };
  const dependencies = { ...h, api, workspaceApi: () => api, wait: async ms => waits.push(ms) };
  await seedAlphaProof(seedConfig, dependencies);
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [5000]);
  const ids = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  assert.equal(ids.functions[0].artifactDigest, `sha256:${createHash('sha256').update(oci.bytes).digest('hex')}`);
  const writes = [...h.writes];
  assert.equal(writes.filter(path => path === `/v1/functions/actions/${ids.functions[0].functionId}`).length, 1);
  await seedAlphaProof(seedConfig, dependencies);
  assert.deepEqual(h.writes, writes);
});

test('seed bounds propagation retries and does not retry other errors', async () => {
  for (const code of ['FUNCTION_NOT_ALLOWLISTED', 'FORBIDDEN']) {
    const h = harness();
    h.installation.temporalEnabled = true;
    let elapsed = 0, attempts = 0;
    await assert.rejects(seedAlphaProof(seedConfig, {
      ...h, now: () => elapsed, wait: async ms => { elapsed += ms; },
      workspaceApi: () => async (path, method, body) => {
        if (body?.prebuiltComponent) {
          attempts++;
          throw Object.assign(new Error('ALPHA_PROOF_API_FAILED'), { code });
        }
        return h.api(path, method, body);
      },
    }), code === 'FUNCTION_NOT_ALLOWLISTED' ? /ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT/ : /ALPHA_PROOF_API_FAILED/);
    assert.equal(elapsed, code === 'FUNCTION_NOT_ALLOWLISTED' ? 180000 : 0);
    assert.equal(attempts, code === 'FUNCTION_NOT_ALLOWLISTED' ? 37 : 1);
  }
});

test('HTTP client preserves only the allow-list propagation code', async () => {
  for (const code of ['FUNCTION_NOT_ALLOWLISTED', 'FORBIDDEN']) {
    const api = jsonClient('https://staging.example', {}, async () => ({
      status: 400, ok: false, json: async () => ({ code, message: 'untrusted response' }),
    }));
    await assert.rejects(api('/'), error => {
      assert.equal(error.message, `ALPHA_PROOF_API_FAILED:400:/:${code}`);
      assert.equal(error.code, code === 'FUNCTION_NOT_ALLOWLISTED' ? code : undefined);
      return true;
    });
  }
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

test('runner serializes absent legacy baseline and selection-only rollback', async () => {
  const h = harness(), data = report();
  delete data.steps.knative;
  data.steps['no-legacy-baseline'] = 'passed';
  data.legacyBaseline = 'absent: installation declares no Knative';
  data.comparison = 'owner-expected';
  data.rollbackVerification = 'selection-only';
  data.rollback = [{ functionId: 'function-id', backend: 'knative', verification: 'selection-only' }];
  Object.assign(data.functions[0], { functionId: 'function-id', before: null,
    warmup: { attempts: 2, durationMs: 1200 } });
  const saved = JSON.parse(await runPythonAlphaProof(runConfig, { ...h, journey: async () => data }));
  assert.equal(saved.steps.knative, undefined);
  assert.equal(saved.steps['no-legacy-baseline'], 'passed');
  assert.equal(saved.functions[0].before, null);
  assert.equal(saved.functions[0].resultsMatch, undefined);
  assert.equal(saved.functions[0].ownerExpectedMatch, true);
  assert.deepEqual(saved.functions[0].warmup, { attempts: 2, durationMs: 1200 });
  assert.equal(saved.rollbackVerification, 'selection-only');
  const mixed = structuredClone(data); mixed.steps.knative = 'passed';
  const refused = harness();
  await assert.rejects(runPythonAlphaProof(runConfig, { ...refused, journey: async () => mixed }), /ALPHA_PROOF_FAILED/);
  assert.equal(refused.maps.size, 0);
});

test('runner refuses mixed legacy and no-baseline reports without storing evidence', async () => {
  for (const change of [
    data => { data.steps['no-legacy-baseline'] = 'passed'; },
    data => { data.comparison = 'owner-expected'; },
    data => { data.legacyBaseline = 'absent: installation declares no Knative'; },
    data => { data.rollbackVerification = 'selection-only'; },
  ]) {
    const h = harness(), data = report(); change(data);
    await assert.rejects(runPythonAlphaProof(runConfig, { ...h, journey: async () => data }), /ALPHA_PROOF_FAILED/);
    assert.equal(h.maps.size, 0);
  }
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

for (const temporalSetting of ['enabled', 'disabled', 'booting', 'unknown', 'wrong-status', 'wrong-code']) {
  test(`seed command preserves credentials and handles Temporal state ${temporalSetting}`, async () => {
    const h = harness(); h.kube.namespace = 'in-falcone-staging';
    const password = randomBytes(32).toString('hex'), token = randomBytes(32).toString('hex'), baoToken = randomBytes(32).toString('hex');
    const env = { ALPHA_PROOF_SCOPE: 'falcone-staging', ALPHA_PROOF_IDS_CONFIGMAP: 'ids',
      FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE: '/mounted/platform',
      ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE: '/mounted/fetcher', ALPHA_PROOF_COMPONENT_OCI_DIGEST: oci.digest,
      ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE: '/mounted/invoker', ALPHA_PROOF_BAO_URL: 'https://bao.example', ALPHA_PROOF_BAO_TOKEN_FILE: '/mounted/bao', ALPHA_PROOF_BAO_PATH: 'secret/data/alpha' };
    let probes = 0;
    const workspaceToken = randomBytes(32).toString('hex');
    const services = { log: h.log, createKubernetesApi: async () => h.kube,
      readFile: async path => path === '/mounted/fetcher' ? seedConfig.fetcherSecret : path === '/mounted/invoker' ? seedConfig.invokerSecret : path === '/mounted/platform' ? JSON.stringify({ username: 'admin', password }) : baoToken,
      fetch: async (url, options) => {
        if (new URL(url).host === 'ghcr.io') return oci.request(url, options);
        if (new URL(url).host === 'issuer.example') {
          const form = new URLSearchParams(options.body);
          assert.equal(form.get('grant_type'), 'client_credentials');
          assert.equal(form.get('client_secret'), h.secrets[0]);
          return { ok: true, json: async () => ({ access_token: workspaceToken }) };
        }
        const target = new URL(url), body = options.body && JSON.parse(options.body);
        let value;
        if (target.host === 'bao.example') {
          assert.equal(h.output.at(-1), 'ALPHA_SEED_PHASE:OPENBAO\n');
          assert.equal(options.headers['X-Vault-Token'], baoToken);
          const path = target.pathname.slice('/v1/'.length);
          if (options.method === 'POST') { assert.equal(body.options.cas, 0); await h.bao.create(path, body.data); value = {}; }
          else { const data = await h.bao.get(path); value = data ? { data: { data } } : null; }
        } else if (target.pathname === '/v1/auth/login-sessions') {
          assert.equal(h.output.at(-1), 'ALPHA_SEED_PHASE:OPERATOR_LOGIN\n');
          assert.equal(body.password, password); value = { tokenSet: { accessToken: token } };
        } else {
          assert.equal(options.headers.authorization, `Bearer ${/^\/v1\/(functions|flows)\//.test(target.pathname) ? workspaceToken : token}`);
          if (target.pathname.endsWith('/schedules')) {
            probes++;
            if (temporalSetting === 'enabled' || (temporalSetting === 'booting' && probes > 1)) {
              return { status: 200, ok: true, json: async () => ({ items: [] }) };
            }
            return { status: temporalSetting === 'wrong-status' ? 503 : 501, ok: false,
              json: async () => ({ code: ['disabled', 'booting', 'wrong-status'].includes(temporalSetting) ? 'FLOW_SCHEDULING_DISABLED' : 'OTHER_ERROR' }) };
          }
          value = await h.api(target.pathname + target.search, options.method, body);
        }
        return { status: value === null ? 404 : 200, ok: true, json: async () => value };
      } };
    await main(['seed'], env, services);
    for (const phase of ['KUBERNETES', 'OPERATOR_LOGIN', 'OPENBAO']) assert.ok(h.output.includes(`ALPHA_SEED_PHASE:${phase}\n`));
    const ids = JSON.parse(h.maps.get('ids').data['ids.json']);
    const base = `/v1/flows/workspaces/${ids.workspaceId}/flows`;
    const versions = await h.api(`${base}/${ids.flows.refusedFlowId}/versions`);
    assert.equal(versions.items.length, temporalSetting === 'disabled' ? 2 : 1);
    assert.equal(versions.items.at(-1).definition.nodes.some(node => node.type === 'sub-flow'), temporalSetting === 'disabled');
    assert.equal((await h.api(base)).items.length, 2);
    assert.equal(h.output.includes('ALPHA_SEED_CONTROL_UPGRADED\n'), temporalSetting === 'disabled');
    assert.equal(h.output.includes('ALPHA_SEED_CONTROL_SKIPPED:TEMPORAL_STATE_UNKNOWN\n'), ['unknown', 'wrong-status', 'wrong-code'].includes(temporalSetting));
    const writes = [...h.writes];
    await main(['seed'], env, services);
    assert.deepEqual(h.writes, writes);
    for (const secret of [password, token, baoToken, ...h.secrets]) {
      assert.equal((h.output.join('') + JSON.stringify([...h.maps])).includes(secret), false);
    }
  });
}

test('runner command consumes ids and mounted credentials and publishes only safe evidence', async () => {
  const h = harness(); h.kube.namespace = 'in-falcone-staging';
  const data = report(), accessToken = randomBytes(32).toString('hex');
  const ids = { tenantId: data.tenantId, workspaceId: data.workspaceId, namedWorkspaceId: data.namedWorkspaceId,
    functions: [{ workload: 'json-transform', functionId: 'function-id', artifactDigest: digest }], namedFunctionIds: ['named'], allowList: ['function-id', 'named'] };
  h.maps.set('ids', { data: { 'ids.json': JSON.stringify(ids) } });
  const credential = { clientId: 'operator-client', clientSecret: h.secrets[0], tokenEndpoint: 'https://issuer.example/token' };
  const files = { '/settings': JSON.stringify({ smoke: { function: ['live-function'], workflow: ['live-workflow'] } }),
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
      assert.equal(config.reuseSeededComponent, true);
      assert.equal(config.functions[0].artifactDigest, digest);
      assert.equal(config.functions[0].componentPath, undefined);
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
    FUNCTIONS_MIGRATION_API_URL: 'https://falcone.example', ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE: '/mounted/platform',
    ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE: '/mounted/invoker' }, {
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
  h.maps.set('ids', { data: { 'ids.json': JSON.stringify({ tenantId: 'tenant', flowsWorkspaceId: 'flows', flows: { nativeFlowId: 'native', refusedFlowId: 'control', functionId: 'function' },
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
    functionSelection: { previous: 'knative', selected: 'native', restored: 'knative' },
    steps: Object.fromEntries(flowSteps.map(step => [step, 'passed'])), activationId: 'activation',
    warmup: { attempts: 1, durationMs: 100 },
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
  h.maps.delete('evidence');
  const { nativeSteps } = await import('../support/flow-alpha-evidence.mjs');
  await main(['run', 'flows-native'], env, { ...services, runFlowStaging: async (config, runEnv, options) => {
    assert.equal(options.nativeOnly, true);
    await services.runFlowStaging(config, runEnv, options);
    return { ...data, native: { ...data.native, cohortVersion: null },
      refused: { status: 422, code: 'NATIVE_DEFINITION_REJECTED', nodeId: 'root', executionCreated: false }, listed: true,
      steps: Object.fromEntries(nativeSteps.map(name => [name, 'passed'])) };
  } });
  const nativeEvidence = JSON.parse(h.maps.get('evidence').data['evidence.json']);
  assert.equal(nativeEvidence.journey, 'flows-native');
  assert.equal(nativeEvidence.native.cohortVersion, null);
  assert.equal(nativeEvidence.cohortVersion, undefined);
  h.maps.delete('evidence');
  await main(['run', 'flows-rehearsal'], env, { ...services, runFlowStaging: async (config, runEnv, options) => {
    assert.equal(options.rehearsal, true);
    await services.runFlowStaging(config, runEnv, options);
    return { ...data, rehearsal: true, nativeRefused: { executionId: 'native', runId: 'engine', backend: 'native',
      cohortVersion: 1, status: 'Failed', auditId: 'audit', actorId: 'invoker', code: 'GW_REVISION_UNAVAILABLE', auditStatus: 404,
      rawBody: 'sensitive-value' }, steps: Object.fromEntries(['preflight', 'publish', 'native-refused', 'temporal', 'move-back'].map(name => [name, 'passed'])) };
  } });
  const rehearsal = JSON.parse(h.maps.get('evidence').data['evidence.json']);
  assert.equal(rehearsal.rehearsal, true);
  assert.equal(rehearsal.journey, 'flows-rehearsal');
  assert.deepEqual(rehearsal.notTested, ['successful native run', 'Function result', 'proof']);
  assert.equal(rehearsal.native, undefined);
  assert.equal(rehearsal.nativeRefused.code, 'GW_REVISION_UNAVAILABLE');
  assert.equal(rehearsal.nativeRefused.rawBody, undefined);
  h.maps.delete('evidence');
  await assert.rejects(main(['run', 'flows-rehearsal'], env, { ...services, runFlowStaging: async (_, __, options) => {
    options.onStep('publish'); options.onFailure(); options.onStep('move-back');
    throw new Error('Bearer sensitive-value https://user:password@example.invalid response body');
  } }), { message: 'ALPHA_PROOF_FAILED' });
  assert.equal(h.maps.has('evidence'), false);
  assert.equal(h.output.at(-1), 'ALPHA_PROOF_FAILED:publish\n');
  const { nativeRefusedCodes } = await import('../support/flow-alpha-staging.mjs');
  for (const code of [...nativeRefusedCodes, 'sensitive-value']) {
    await assert.rejects(main(['run', 'flows-rehearsal'], env, { ...services, runFlowStaging: async (_, __, options) => {
      options.onStep('native-refused'); options.onFailure(); options.onStep('move-back');
      throw new Error(`FLOW_REHEARSAL_FAILED:native-refused:${code}`);
    } }), { message: 'ALPHA_PROOF_FAILED' });
    assert.equal(h.output.at(-1), `ALPHA_PROOF_FAILED:native-refused${nativeRefusedCodes.has(code) ? `:${code}` : ''}\n`);
    assert.equal(h.maps.has('evidence'), false);
  }
  for (const step of flowSteps) {
    h.maps.delete('evidence'); data.steps[step] = 'skipped';
    await assert.rejects(main(['run', 'flows'], env, services), /ALPHA_PROOF_FAILED/);
    assert.equal(h.maps.has('evidence'), false); data.steps[step] = 'passed';
  }
});

test('flows runner reports a disabled switch before accessing mounts or APIs', async () => {
  await assert.rejects(main(['run', 'flows'], { ALPHA_PROOF_SCOPE: 'falcone-staging', FLOWS_NATIVE_ALPHA: 'false' }), /ALPHA_NOT_ENABLED/);
});

test('seed refuses a missing or malformed fetcher secret before any mutation', async () => {
  for (const fetcherSecret of [undefined, randomBytes(32).toString('hex') + '\n', randomBytes(31).toString('hex')]) {
    const h = harness();
    await assert.rejects(seedAlphaProof({ ...seedConfig, fetcherSecret }, h), /ALPHA_PROOF_FETCHER_SECRET_REQUIRED/);
    assert.deepEqual(h.writes, []);
  }
});

test('flow ids are authoritative and settings are optional or equal', () => {
  const flows = { nativeFlowId: 'native', refusedFlowId: 'control', functionId: 'function' };
  assert.deepEqual(resolveFlowIds({ flows }), flows);
  assert.deepEqual(resolveFlowIds({ flows }, flows), flows);
  for (const key of Object.keys(flows)) assert.throws(() => resolveFlowIds({ flows }, { [key]: 'other' }), /MISMATCH/);
  assert.throws(() => resolveFlowIds({}), /MISMATCH/);
});

test('seed publishes the native and refused control shapes bound to a dedicated function', async () => {
  const h = harness(), calls = [];
  await seedAlphaProof(seedConfig, { ...h, api: async (...args) => { calls.push(args); return h.api(...args); }, workspaceApi: () => async (...args) => { calls.push(args); return h.api(...args); } });
  const ids = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  const definitions = calls.filter(([path, method]) => path.endsWith('/flows') && method === 'POST');
  assert.equal(definitions.length, 2);
  const { validateFlowDefinitionSchema } = await import('../../packages/internal-contracts/src/flow-definition-schema-validator.mjs');
  const { validateFlowDefinition } = await import('../../packages/internal-contracts/src/flow-definition-validator.mjs');
  for (const [, , body] of definitions) {
    assert.deepEqual(validateFlowDefinitionSchema(body.definition), { ok: true, errors: [] });
    assert.deepEqual(validateFlowDefinition(body.definition, { taskTypeCatalog: ['functions.invoke'] }), { ok: true, errors: [] });
  }
  const native = definitions[0][2].definition;
  assert.deepEqual(native.nodes.map(node => node.type), ['sequence', 'task']);
  assert.equal(native.nodes[1].taskType, 'functions.invoke');
  assert.equal(native.nodes[1].input.actionId, ids.flows.functionId);
  assert.deepEqual(definitions[1][2].definition.nodes.map(node => node.type), ['parallel', 'wait', 'wait']);
  assert.deepEqual(definitions[1][2].definition.nodes[0].branches, ['left', 'right']);
  assert.equal(JSON.stringify(definitions[1][2].definition).includes('functions.invoke'), false);
  assert.equal(calls.filter(([path, method]) => path.endsWith('/versions') && method === 'POST').length, 3);
  assert.equal(ids.allowList.includes(ids.flows.functionId), true);
  assert.ok(calls.some(([path, , body]) => body?.alphaProofInvoker && path === `/v1/workspaces/${ids.flowsWorkspaceId}/service-accounts`));
  assert.equal(ids.flowsWorkspaceId, ids.workspaceId);
  assert.equal(ids.flows.functionId, ids.functions[0].functionId);
  assert.ok(definitions.every(([path]) => path === `/v1/flows/workspaces/${ids.workspaceId}/flows`));
  assert.equal(calls.some(([, , body]) => body?.actionName === 'flow-json-transform'), false);
});

test('seed refuses ambiguous functions and flows', async () => {
  for (const type of ['function', 'flow']) {
    const h = harness();
    await assert.rejects(seedAlphaProof(seedConfig, { ...h, workspaceApi: () => async (path, method, body) => {
      if ((!method || method === 'GET') && (type === 'function' ? path.endsWith('/actions') : path.endsWith('/flows'))) {
        return { items: Array.from({ length: 2 }, () => type === 'function' ? { actionName: 'json-transform' } : { name: 'alpha-native-candidate' }) };
      }
      return h.api(path, method, body);
    } }), /AMBIGUOUS/);
  }
});

test('smoke defaults point at shipped Node TAP journeys', async () => {
  const { defaultSmokeCommand } = await import('../support/python-alpha-staging.mjs');
  const { access } = await import('node:fs/promises');
  for (const name of ['function', 'workflow']) {
    const command = defaultSmokeCommand(name);
    assert.deepEqual(command.slice(0, 2), [process.execPath, '--test']);
    await access(command[2]);
  }
});

test('shipped smoke journeys fail with sanitized TAP rather than skipping missing credentials', async () => {
  const { defaultSmokeCommand } = await import('../support/python-alpha-staging.mjs');
  for (const name of ['function', 'workflow']) {
    const [executable, ...args] = defaultSmokeCommand(name);
    assert.throws(() => execFileSync(executable, args, { env: { PATH: process.env.PATH }, encoding: 'utf8', stdio: 'pipe' }), error => {
      assert.match(error.stdout, /# tests 1\b/);
      assert.match(error.stdout, /# fail 1\b/);
      assert.match(error.stdout, /# skipped 0\b/);
      assert.match(error.stdout, /STAGING_(FUNCTION|WORKFLOW)_SMOKE_FAILED/);
      return true;
    });
  }
});

test('main preserves the fixed public error inventory and rejects untrusted suffixes', async () => {
  const codes = [
    'ALPHA_NOT_ENABLED',
    'ALPHA_NOT_ENABLED:BACKEND_SELECTION_ROUTE_UNAVAILABLE',
    'ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT',
    'ALPHA_PROOF_API_FAILED',
    'ALPHA_PROOF_BAO_PATH_INVALID',
    'ALPHA_PROOF_BUILD_IDENTITY_REQUIRED',
    'ALPHA_PROOF_COMMAND_UNKNOWN',
    'ALPHA_PROOF_COMPONENT_SOURCE_MISMATCH',
    'ALPHA_PROOF_CREDENTIAL_REQUIRED',
    'ALPHA_PROOF_EVIDENCE_ALREADY_EXISTS',
    'ALPHA_PROOF_FAILED',
    'ALPHA_PROOF_FETCHER_SECRET_REQUIRED',
    'ALPHA_PROOF_FLOW_IDS_MISMATCH',
    'ALPHA_PROOF_HTTPS_REQUIRED',
    'ALPHA_PROOF_INVALID_ID',
    'ALPHA_PROOF_INVOKER_SECRET_REQUIRED',
    'ALPHA_PROOF_NAMESPACE_REFUSED',
    'ALPHA_PROOF_OPERATOR_AUTH_FAILED',
    'ALPHA_PROOF_RESPONSE_INVALID',
    'ALPHA_PROOF_SECRET_IN_EVIDENCE',
    'ALPHA_PROOF_SETTING_REQUIRED',
    'ALPHA_PROOF_TRANSPORT_FAILED',
    'ALPHA_PROOF_UNKNOWN_JOURNEY',
    'ALPHA_SEED_AMBIGUOUS_OBJECT',
    'ALPHA_SEED_IDS_CONFIGMAP_CONFLICT',
    'ALPHA_SEED_INCOMPLETE_COLLECTION',
    'ALPHA_SEED_INVALID_COLLECTION',
    'ALPHA_SEED_SECRET_IN_IDS',
    'MISSING_PREREQUISITE:DATABASE_URL',
    'MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_OPERATOR_TOKEN',
    'MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN',
    'MISSING_PREREQUISITE:FUNCTIONS_MIGRATION_API_URL',
    'MISSING_PREREQUISITE:NATIVE_WORKER_READINESS_URL',
    'MISSING_PREREQUISITE:tenantId',
    'MISSING_PREREQUISITE:workspaceId',
    'MISSING_PREREQUISITE:namedWorkspaceId',
    'MISSING_PREREQUISITE:evidencePath',
    'MISSING_PREREQUISITE:namedFunctionIds',
    'MISSING_PREREQUISITE:functionId',
    'MISSING_PREREQUISITE:ACTIVATION_HISTORY',
    'MISSING_PREREQUISITE:NAMED_FUNCTION_NOT_FOUND',
    'MISSING_PREREQUISITE:EXISTING_STAGING_FUNCTION_SMOKE',
    'MISSING_PREREQUISITE:EXISTING_STAGING_WORKFLOW_SMOKE',
    'MISSING_PREREQUISITE:FLOW_ALPHA_OPERATOR_TOKEN',
    'MISSING_PREREQUISITE:FLOW_ALPHA_API_TOKEN',
    'MISSING_PREREQUISITE:FLOW_ALPHA_API_URL',
    'MISSING_PREREQUISITE:component:json-transform',
    'MISSING_PREREQUISITE:prebuilt-payload:json-transform',
    'MISSING_PREREQUISITE:COMPONENT_OR_PAYLOAD:json-transform',
    'MISSING_CONFIG:workspaceId',
    'MISSING_CONFIG:tenantId',
    'MISSING_CONFIG:nativeFlowId',
    'MISSING_CONFIG:refusedFlowId',
    'MISSING_CONFIG:functionId',
    'MISSING_CONFIG:evidencePath',
    'ACTIVE_REVISION_ARTIFACT_MISMATCH',
    'ACTIVE_REVISION_PROFILE_MISMATCH',
    'ACTIVE_REVISION_RUNTIME_MISMATCH',
    'ACTIVE_REVISION_SOURCE_MISMATCH',
    'ALPHA_SHAPE_REQUIRED',
    'API_ORIGIN_MUST_NOT_CONTAIN_CREDENTIALS_OR_QUERY',
    'COMPONENT_DIGEST_MISMATCH',
    'COMPONENT_SOURCE_MISMATCH',
    'DEDICATED_TEST_WORKSPACE_REQUIRED',
    'EVIDENCE_PATH_MUST_BE_UNDER_DOCS',
    'FLOW_NOT_SUCCESSFUL',
    'FUNCTION_BINDING_MISMATCH',
    'FUNCTION_INVOKE_REQUIRED',
    'FUNCTION_NOT_PYTHON',
    'LOCATOR_BACKEND_MISMATCH',
    'NAMED_WORKSPACE_MUST_BE_SEPARATE',
    'NEW_FUNCTION_ACTIVATION_REQUIRED',
    'ONE_FUNCTION_TASK_REQUIRED',
    'OWNER_FIXTURE_DIGEST_MISMATCH',
    'PUBLIC_ACTIVATION_HISTORY_MISSING',
    'PUBLIC_INVOCATION_FAILED',
    'REUSED_WORKLOAD_FUNCTIONS_REQUIRED',
    'SEQUENCE_REQUIRED',
    'TEST_WORKSPACE_MUST_START_OUTSIDE_COHORT',
    'MIGRATION_COMMAND_FAILED',
    'MIGRATION_REPORT_INVALID',
    'STAGING_API_UNAVAILABLE',
    'STAGING_FUNCTION_SMOKE_FAILED',
    'STAGING_WORKFLOW_SMOKE_FAILED',
    'UNKNOWN_STAGING_SMOKE',
  ];
  codes.push('ALPHA_PROOF_API_FAILED:502:/v1/workspaces:CREATE_SA_FAILED', 'ALPHA_PROOF_API_FAILED:401:/v1/auth', 'ALPHA_PROOF_TRANSPORT_FAILED:api.example:ECONNREFUSED',
    'ALPHA_PROOF_TRANSPORT_FAILED:[::1]:8443:ECONNREFUSED',
    'ALPHA_PROOF_SETTING_REQUIRED:ALPHA_PROOF_BAO_TOKEN_FILE', 'STAGING_API_HTTP_403', 'STAGING_API_HTTP_403:FORBIDDEN', 'STAGING_API_HTTP_500:');
  const invoke = error => main(['seed'], { ALPHA_PROOF_SCOPE: 'falcone-staging' }, {
    log: () => {}, createKubernetesApi: async () => { throw error; },
  });
  const settings = [
    'ALPHA_PROOF_DATABASE_URL_FILE',
    'ALPHA_PROOF_BAO_TOKEN_FILE',
    'ALPHA_PROOF_BAO_PATH',
    'ALPHA_PROOF_BAO_URL',
    'ALPHA_PROOF_COMMIT',
    'ALPHA_PROOF_COMPONENT_OCI_DIGEST',
    'ALPHA_PROOF_CREDENTIALS_FILE',
    'ALPHA_PROOF_EVIDENCE_CONFIGMAP',
    'ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE',
    'ALPHA_PROOF_IDS_CONFIGMAP',
    'ALPHA_PROOF_IMAGE_DIGEST',
    'ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE',
    'ALPHA_PROOF_RUN_ID',
    'ALPHA_PROOF_SETTINGS_FILE',
    'ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE',
    'FUNCTIONS_MIGRATION_API_URL',
  ];
  codes.push(...settings.map(name => `ALPHA_PROOF_SETTING_REQUIRED:${name}`));
  for (const code of codes) await assert.rejects(invoke(new Error(code)), { message: code });
  for (const code of ['KUBE_HTTP_403', 'KUBE_CONFIG_UNAVAILABLE', 'KUBE_RESPONSE_INVALID', 'KUBE_REQUEST_FAILED', 'KUBE_DRAIN_TIMEOUT']) {
    await assert.rejects(invoke(Object.assign(new Error('untrusted library message'), { code })), { message: code });
  }
  const privateValue = randomBytes(32).toString('hex');
  for (const message of [privateValue, `Bearer ${privateValue}`, 'raw library message',
    `ALPHA_PROOF_SETTING_REQUIRED:${privateValue}`, `ALPHA_SEED_${privateValue}`, `STAGING_API_HTTP_403:${privateValue.toUpperCase()}`,
    `ALPHA_PROOF_API_FAILED:401:/v1/auth?token=${privateValue}`,
    `ALPHA_PROOF_TRANSPORT_FAILED:api.example:${privateValue}`]) {
    await assert.rejects(invoke(new Error(message)), { message: 'ALPHA_PROOF_COMMAND_FAILED' });
  }
});

test('HTTP diagnostics retain only status, route prefix, host and a known cause code', async () => {
  const rejected = jsonClient('https://api.example', {}, async () => ({ status: 401, ok: false, json: async () => ({ message: randomBytes(32).toString('hex') }) }));
  await assert.rejects(rejected('/v1/auth/login-sessions?private=value'), { message: 'ALPHA_PROOF_API_FAILED:401:/v1/auth' });
  for (const code of ['ECONNREFUSED', 'untrusted']) {
    const unavailable = jsonClient('https://api.example', {}, async () => {
      throw new Error('private transport message', { cause: { code } });
    });
    await assert.rejects(unavailable('/'), { message: `ALPHA_PROOF_TRANSPORT_FAILED:api.example:${code === 'ECONNREFUSED' ? code : 'UNKNOWN'}` });
  }
});

test('seed logs the Kubernetes phase before client initialization fails', async () => {
  const output = [];
  await assert.rejects(main(['seed'], { ALPHA_PROOF_SCOPE: 'falcone-staging' }, {
    log: text => output.push(text),
    createKubernetesApi: async () => {
      assert.deepEqual(output, ['ALPHA_SEED_PHASE:KUBERNETES\n']);
      throw Object.assign(new Error('private client details'), { code: 'KUBE_CONFIG_UNAVAILABLE' });
    },
  }), { message: 'KUBE_CONFIG_UNAVAILABLE' });
});

test('HTTP failure diagnostics include only bounded platform codes', async () => {
  for (const code of ['CREATE_SA_FAILED', 'AB', 'A'.repeat(64), 'A', 'A'.repeat(65), 'Bad_CODE', 'BAD\n', {}, null]) {
    const api = jsonClient('https://staging.example', {}, async () => Response.json({ code, message: 'untrusted response' }, { status: 502 }));
    const valid = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) && !code.includes('\n');
    await assert.rejects(api('/v1/workspaces/private/service-accounts'), {
      message: `ALPHA_PROOF_API_FAILED:502:/v1/workspaces${valid ? `:${code}` : ''}`,
    });
  }
});

test('seed binds every Function deployment and prebuilt update and every flow write to its workspace operator', async () => {
  const h = harness(), calls = [], bindings = new Map();
  const api = async (path, method, body) => {
    assert.equal(/^\/v1\/(functions|flows)\//.test(path), false, 'platform login cannot perform workspace calls');
    const result = await h.api(path, method, body);
    if (path.endsWith('/credential-issuance')) result.clientId = path.split('/')[3];
    return result;
  };
  await seedAlphaProof(seedConfig, { ...h, api, workspaceApi: credential => async (path, method = 'GET', body) => {
    const workspaceId = credential.clientId;
    calls.push({ workspaceId, path, method });
    if (path === '/v1/functions/actions') {
      assert.equal(body.workspaceId, workspaceId);
      const result = await h.api(path, method, body);
      bindings.set(result.resourceId, workspaceId);
      return result;
    }
    if (method === 'PATCH' && path.startsWith('/v1/functions/')) assert.equal(bindings.get(path.split('/').at(-1)), workspaceId);
    else assert.equal(path.split('/')[4], workspaceId);
    return h.api(path, method, body);
  } });
  assert.equal(calls.filter(call => call.path === '/v1/functions/actions' && call.method === 'POST').length, 2);
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 2);
  assert.equal(calls.filter(call => call.path.startsWith('/v1/flows/') && call.method === 'POST').length, 5);
});

test('seed creates no account, OpenBao record or credential for alpha-flows and keeps functions credentials working', async () => {
  const h = harness(), calls = [];
  const api = async (...args) => { calls.push(args); return h.api(...args); };
  const stored = { clientId: 'stored-client', clientSecret: h.secrets[0], tokenEndpoint: 'https://issuer.example' };
  h.values.set('secret/data/alpha/functions/operator', { ...stored });
  h.values.set('secret/data/alpha/functions/test', { ...stored });
  const before = structuredClone([...h.values]);
  const used = [];
  const deps = { ...h, api, workspaceApi: credential => { used.push(credential); return api; } };
  await seedAlphaProof(seedConfig, deps);
  await seedAlphaProof(seedConfig, deps);
  const ids = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  assert.equal([...h.values.keys()].some(path => path.includes('/flows/')), false);
  assert.deepEqual([...h.values].filter(([path]) => path.includes('/functions/')), before);
  assert.deepEqual([...h.values.keys()].sort(), ['secret/data/alpha/dry-run/operator', 'secret/data/alpha/dry-run/test',
    'secret/data/alpha/functions/operator', 'secret/data/alpha/functions/test']);
  // Only the two dry-run credentials are issued; functions/* are reused as stored.
  assert.equal(calls.filter(([path]) => path.endsWith('/credential-issuance')).length, 2);
  assert.ok(used.some(credential => credential.clientId === stored.clientId));
  assert.ok(ids.flowsWorkspaceId);
});

test('seed upgrades the previous IDs layout once, keeps other identities, and a rerun is idempotent', async () => {
  const h = harness();
  await seedAlphaProof(seedConfig, h);
  const current = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  const previous = { ...current, flowsWorkspaceId: 'old-flows-workspace',
    flows: { nativeFlowId: 'old-native', refusedFlowId: 'old-refused', functionId: 'old-flow-json-transform' } };
  h.maps.set(seedConfig.idsConfigMap, { data: { 'ids.json': JSON.stringify(previous) } });
  await seedAlphaProof(seedConfig, h);
  const upgraded = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  assert.deepEqual(upgraded, current);
  assert.ok(h.output.includes('upgraded alpha-proof-ids\n'));
  const writes = [...h.writes];
  await seedAlphaProof(seedConfig, h);
  assert.deepEqual(h.writes, writes);
  assert.deepEqual(JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']), current);
});

test('seed refuses to replace an IDs ConfigMap whose unrelated identities differ', async () => {
  const h = harness();
  await seedAlphaProof(seedConfig, h);
  const current = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  const foreign = { ...current, flowsWorkspaceId: 'old-flows-workspace', tenantId: 'another-tenant' };
  h.maps.set(seedConfig.idsConfigMap, { data: { 'ids.json': JSON.stringify(foreign) } });
  await assert.rejects(seedAlphaProof(seedConfig, h), /ALPHA_SEED_IDS_CONFIGMAP_CONFLICT/);
});

test('Seed upgrades a supported control once and its published control fails real translation', async () => {
  const h = harness();
  const calls = [];
  const dependencies = { ...h, workspaceApi: () => async (...args) => { calls.push(args); return h.api(...args); } };
  // An existing Temporal installation has the two original published flows.
  h.installation.temporalEnabled = true;
  await seedAlphaProof(seedConfig, dependencies);
  assert.equal(calls.filter(([path, method]) => path.startsWith('/v1/flows/') && method === 'PATCH').length, 0);
  const before = [...h.writes];
  h.installation.temporalEnabled = true;
  await seedAlphaProof(seedConfig, dependencies);
  assert.deepEqual(h.writes, before);
  calls.length = 0;
  h.installation.temporalEnabled = false;
  await seedAlphaProof(seedConfig, dependencies);
  const ids = JSON.parse(h.maps.get(seedConfig.idsConfigMap).data['ids.json']);
  const base = `/v1/flows/workspaces/${ids.workspaceId}/flows`;
  const flows = await h.api(base);
  assert.equal(flows.items.length, 2);
  const versions = await h.api(`${base}/${ids.flows.refusedFlowId}/versions`);
  assert.equal(versions.items.length, 2);
  const { validateFlowDefinitionSchema } = await import('../../packages/internal-contracts/src/flow-definition-schema-validator.mjs');
  const { validateFlowDefinition } = await import('../../packages/internal-contracts/src/flow-definition-validator.mjs');
  assert.deepEqual(validateFlowDefinitionSchema(versions.items[1].definition), { ok: true, errors: [] });
  assert.deepEqual(validateFlowDefinition(versions.items[1].definition, { resolveSubFlow: ref => ref.flowId === ids.flows.nativeFlowId && ref.flowVersion === '1' }), { ok: true, errors: [] });
  const { translateNativeDefinition } = await import('../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs');
  assert.throws(() => translateNativeDefinition({ flowId: ids.flows.refusedFlowId, version: 2, definition: versions.items[1].definition }),
    { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: native-unsupported' });
  assert.equal(calls.filter(([path, method]) => path.startsWith('/v1/flows/') && method === 'PATCH').length, 1);
  calls.length = 0;
  h.installation.temporalEnabled = false;
  await seedAlphaProof(seedConfig, dependencies);
  assert.equal(calls.filter(([path, method]) => path.startsWith('/v1/flows/') && (method === 'PATCH' || method === 'POST')).length, 0);
});


test('native proof reports the fixed missing unsupported control code without exposing other errors', async () => {
  for (const message of ['CONTROL_UNSUPPORTED_NODE_REQUIRED', 'private response']) {
    const h = harness();
    await assert.rejects(runAlphaProof({ ...runConfig, journey: 'flows-native' }, { ...h,
      journey: async onStep => { onStep('refused'); throw new Error(message); },
    }), /ALPHA_PROOF_FAILED/);
    assert.equal(h.output.at(-1), `ALPHA_PROOF_FAILED:refused${message === 'CONTROL_UNSUPPORTED_NODE_REQUIRED' ? `:${message}` : ''}\n`);
  }
});
