import { NATIVE_NODE_KINDS } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { pullAlphaProofComponent, deriveAlphaProofComponent } from './alpha-proof-component.mjs';
import { flowNativeEvidence, nativeSteps, flowEvidence, flowRehearsalEvidence, rehearsalSteps, nativeRefusedCodes, requiredSteps as flowSteps } from '../../tests/support/flow-alpha-evidence.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readOwnerWorkloads } from '../../tests/support/python-alpha-staging.mjs';
import { validateEvidence, requiredSteps } from '../../tests/support/python-alpha-evidence.mjs';

export function requireProofScope(scope) {
  if (scope === 'falcone-staging') return;
  const reason = !scope ? 'missing' : ['production', 'prod'].includes(scope) ? 'production' : 'unsupported';
  throw new Error(`ALPHA_PROOF_SCOPE_REFUSED:${reason}: only falcone-staging is permitted`);
}
const safeDiagnostics = new Set(['FUNCTION_NOT_PYTHON', 'FUNCTION_NOT_IDLE', 'FUNCTION_NOT_ALLOWLISTED',
  'CURRENT_SOURCE_COMPONENT_MISSING', 'STALE_SOURCE_DIGEST', 'COMPONENT_BUILD_EVIDENCE_MISMATCH',
  'WORKER_NOT_READY', 'INSTALLATION_PREFLIGHT_FAILED', 'COMPONENT_EVIDENCE_INVALID', 'STALE_GENERATION',
  'INSTALLATION_SCOPE_REJECTED', 'ALPHA_SWITCH_OFF', 'FORBIDDEN', 'VERIFIED_SCOPE_REQUIRED',
  'FUNCTION_CHECK_UNAVAILABLE', 'SOURCE_CHECK_UNAVAILABLE']);
const id = value => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(value)) throw new Error('ALPHA_PROOF_INVALID_ID');
  return value;
};

// The seed before the relocation kept the flows in alpha-flows. That layout may be replaced
// only when every other identity is unchanged and only the flows part differs.
function isPreviousIdsLayout(currentData, nextData) {
  try {
    const keys = Object.keys(currentData ?? {});
    if (keys.length !== 1 || keys[0] !== 'ids.json') return false;
    const old = JSON.parse(currentData['ids.json']);
    const next = JSON.parse(nextData['ids.json']);
    if (!old?.flows || typeof old.flows !== 'object') return false;
    if (!isDeepStrictEqual(Object.keys(old).sort(), Object.keys(next).sort())) return false;
    if (!isDeepStrictEqual(Object.keys(old.flows).sort(), Object.keys(next.flows).sort())) return false;
    if (old.flowsWorkspaceId === old.workspaceId || typeof old.flowsWorkspaceId !== 'string') return false;
    const { flowsWorkspaceId: _a, flows: _b, ...oldRest } = old;
    const { flowsWorkspaceId: _c, flows: _d, ...nextRest } = next;
    return isDeepStrictEqual(oldRest, nextRest);
  } catch { return false; }
}

// Only fixed labels and validated ids reach the log or ConfigMap. API objects and
// exception messages may contain credentials, so they are never emitted.
export async function seedAlphaProof(config, { api, workspaceApi, bao, kube, log = () => {}, wait = sleep, now = Date.now }) {
  requireProofScope(config.scope);
  if (!/^[a-f0-9]{64}(?![\s\S])/.test(config.invokerSecret ?? '')) throw new Error('ALPHA_PROOF_INVOKER_SECRET_REQUIRED');
  if (!/^[a-f0-9]{64}(?![\s\S])/.test(config.fetcherSecret ?? '')) throw new Error('ALPHA_PROOF_FETCHER_SECRET_REQUIRED');
  const secrets = [...config.secrets ?? [], config.invokerSecret, config.fetcherSecret];
  const ensure = async (path, field, name, body, resultId, call = api) => {
    const response = await call(path);
    if (!Array.isArray(response?.items)) throw new Error('ALPHA_SEED_INVALID_COLLECTION');
    const items = [...response.items];
    if (path === '/v1/tenants') {
      while (items.length < response.total) {
        const page = await api(`${path}?limit=100&offset=${items.length}`);
        if (!page.items?.length) throw new Error('ALPHA_SEED_INCOMPLETE_COLLECTION');
        items.push(...page.items);
      }
    }
    const matches = items.filter(item => item[field] === name);
    if (matches.length > 1) throw new Error('ALPHA_SEED_AMBIGUOUS_OBJECT');
    const value = matches[0] ?? await call(path, 'POST', body);
    log(`${matches.length ? 'reused' : 'created'} ${name}\n`);
    return id(value[resultId]);
  };
  const tenantId = await ensure('/v1/tenants', 'slug', 'alpha-proofs',
    { slug: 'alpha-proofs', displayName: 'Alpha proofs' }, 'tenantId');
  const workspaces = {};
  for (const name of ['functions', 'flows', 'dry-run']) {
    workspaces[name] = await ensure(`/v1/tenants/${tenantId}/workspaces`, 'slug', `alpha-${name}`,
      { slug: `alpha-${name}`, displayName: `Alpha ${name}`, environment: 'staging' }, 'workspaceId');
  }
  const workspaceClients = {};
  // The flows proof runs in alpha-functions with the functions/* credentials, so alpha-flows
  // gets no account, no credential and no OpenBao record from this seed.
  for (const name of ['functions', 'dry-run']) {
    for (const kind of ['operator', 'test']) {
      const displayName = kind === 'operator' ? 'alpha-proof-operator' : 'alpha-test';
      const sa = await ensure(`/v1/workspaces/${workspaces[name]}/service-accounts`, 'displayName', displayName,
        { displayName, ...(kind === 'operator' ? { alphaProofOperator: true } : {}) }, 'serviceAccountId');
      // Reconcile roles for operators created by an earlier seed before using their credentials.
      if (kind === 'operator') await api(`/v1/workspaces/${workspaces[name]}/service-accounts`, 'POST',
        { displayName, alphaProofOperator: true });
      const path = `${config.baoPath}/${name}/${kind}`;
      let credential = await bao.get(path);
      const credentialExists = Boolean(credential);
      if (!credential) {
        credential = await api(`/v1/workspaces/${workspaces[name]}/service-accounts/${sa}/credential-issuance`, 'POST', {});
        await bao.create(path, { clientId: credential.clientId, clientSecret: credential.clientSecret, tokenEndpoint: credential.tokenEndpoint });
      }
      secrets.push(credential.clientSecret);
      if (kind === 'operator') workspaceClients[workspaces[name]] = workspaceApi(credential);
      log(`${credentialExists ? 'reused' : 'created'} alpha-${name}-${kind}-credential\n`);
    }
  }
  // Let the gated endpoint verify the fixed client id even on retries; a matching
  // display name alone cannot establish that the platform client was registered.
  const invoker = await api(`/v1/workspaces/${workspaces.functions}/service-accounts`, 'POST',
    { alphaProofInvoker: true, clientSecret: config.invokerSecret });
  id(invoker.serviceAccountId);
  log('registered alpha-proof-invoker\n');
  const fetcher = await api(`/v1/workspaces/${workspaces.functions}/service-accounts`, 'POST',
    { alphaProofFetcher: true, clientSecret: config.fetcherSecret });
  id(fetcher.serviceAccountId);
  log('registered alpha-proof-fetcher\n');
  const [workload] = await readOwnerWorkloads();
  const functions = [];
  for (const [name, workspaceId] of [['json-transform', workspaces.functions], ['python-dry-run', workspaces['dry-run']]]) {
    const call = workspaceClients[workspaceId];
    const items = (await call(`/v1/functions/workspaces/${workspaceId}/actions`)).items;
    if (!Array.isArray(items)) throw new Error('ALPHA_SEED_INVALID_COLLECTION');
    const matches = items.filter(fn => fn.actionName === name);
    if (matches.length > 1) throw new Error('ALPHA_SEED_AMBIGUOUS_OBJECT');
    const existing = matches[0];
    const fn = existing ?? await call('/v1/functions/actions', 'POST', {
      workspaceId, actionName: name, source: { inlineCode: workload.source },
      execution: { runtime: 'python:3.12', entrypoint: 'handle' },
    });
    functions.push(id(fn.resourceId));
    log(`${existing ? 'reused' : 'created'} ${name}\n`);
  }
  // Both flows live in alpha-functions, the only workspace with a worker pool, and the
  // candidate invokes json-transform (functions[0]) with a literal input.
  const flowsApi = workspaceClients[workspaces.functions];
  const flowBase = `/v1/flows/workspaces/${workspaces.functions}/flows`;
  const task = nodeId => ({ id: nodeId, type: 'task', taskType: 'functions.invoke',
    input: { actionId: functions[0], params: workload.input } });
  // The executor wires triggers before listening. Reconfirm a disabled answer after
  // a grace period as well, so a transient boot response cannot upgrade the control.
  let temporalEnabled;
  const schedulesPath = `/v1/flows/workspaces/${workspaces.functions}/schedules`;
  const probeTemporal = async () => {
    try {
      const schedules = await flowsApi(schedulesPath);
      return Array.isArray(schedules?.items) ? true : undefined;
    } catch (error) {
      return error?.message === 'ALPHA_PROOF_API_FAILED:501:/v1/flows:FLOW_SCHEDULING_DISABLED' ? false : undefined;
    }
  };
  temporalEnabled = await probeTemporal();
  if (temporalEnabled === false) {
    await wait(5000);
    temporalEnabled = await probeTemporal();
  }
  if (temporalEnabled === undefined) log('ALPHA_SEED_CONTROL_SKIPPED:TEMPORAL_STATE_UNKNOWN\n');
  const flowIds = [];
  for (const [name, nodes] of [
    ['alpha-native-candidate', [{ id: 'root', type: 'sequence', steps: ['invoke'] }, task('invoke')]],
    // Temporal completes this control using waits without invoking a function.
    ['alpha-temporal-control', [{ id: 'root', type: 'parallel', branches: ['left', 'right'] },
      { id: 'left', type: 'wait', duration: 'PT1S' }, { id: 'right', type: 'wait', duration: 'PT1S' }]],
  ]) {
    const flowId = await ensure(flowBase, 'name', name, { name, definition: { apiVersion: 'v1.0', name, nodes } }, 'flowId', flowsApi);
    const versions = await flowsApi(`${flowBase}/${flowId}/versions`);
    if (!Array.isArray(versions?.items)) throw new Error('ALPHA_SEED_INVALID_COLLECTION');
    if (!versions.items.length) versions.items.push(await flowsApi(`${flowBase}/${flowId}/versions`, 'POST', {}));
    // Unknown installation state preserves the wait-only Temporal control.
    if (name === 'alpha-temporal-control' && temporalEnabled === false) {
      const latest = versions.items.reduce((a, b) => Number(a.version) > Number(b.version) ? a : b);
      const published = await flowsApi(`${flowBase}/${flowId}/versions/${latest.version}`);
      if (!published.definition.nodes.some(node => !NATIVE_NODE_KINDS.includes(node.type)
        || (node.type === 'sub-flow' && !/^sha256:[a-f0-9]{64}$/.test(node.compiledPlanHash ?? '')))) {
        const definition = structuredClone(published.definition);
        const uniqueId = base => {
          let candidate = base;
          while (definition.nodes.some(node => node.id === candidate)) candidate += '-next';
          return candidate;
        };
        const unsupportedId = uniqueId('native-unsupported');
        definition.nodes.unshift({ id: uniqueId('native-control'), type: 'sequence', steps: [definition.nodes[0].id, unsupportedId] });
        definition.nodes.push({ id: unsupportedId, type: 'sub-flow', flowId: flowIds[0], flowVersion: '1' });
        await flowsApi(`${flowBase}/${flowId}`, 'PATCH', { definition });
        await flowsApi(`${flowBase}/${flowId}/versions`, 'POST', {});
        log('ALPHA_SEED_CONTROL_UPGRADED\n');
      }
    }
    flowIds.push(flowId);
  }
  const pulled = await pullAlphaProofComponent(config.componentDigest, config.componentRequest);
  const { record, bytes } = pulled;
  if (record.sourceDigest !== `sha256:${createHash('sha256').update(workload.source).digest('hex')}`) throw new Error('ALPHA_PROOF_COMPONENT_SOURCE_MISMATCH');
  const payload = deriveAlphaProofComponent(record, bytes, pulled);
  const data = { 'ids.json': JSON.stringify({ tenantId, workspaceId: workspaces.functions,
    flowsWorkspaceId: workspaces.functions, namedWorkspaceId: workspaces['dry-run'],
    functions: [{ workload: 'json-transform', functionId: functions[0], artifactDigest: payload.artifactDigest }], namedFunctionIds: [functions[1]],
    flows: { nativeFlowId: flowIds[0], refusedFlowId: flowIds[1], functionId: functions[0] },
    allowList: functions.slice(0, 2) }) };
  if (secrets.some(secret => secret && JSON.stringify(data).includes(secret))) throw new Error('ALPHA_SEED_SECRET_IN_IDS');
  log('ALPHA_SEED_PHASE:KUBERNETES\n');
  const current = await kube.getConfigMap(config.idsConfigMap);
  if (!current) await kube.createConfigMap(config.idsConfigMap, data);
  else if (!isDeepStrictEqual(current.data, data)) {
    if (!isPreviousIdsLayout(current.data, data) || typeof kube.replaceConfigMap !== 'function') throw new Error('ALPHA_SEED_IDS_CONFIGMAP_CONFLICT');
    await kube.replaceConfigMap(config.idsConfigMap, data);
    log('upgraded alpha-proof-ids\n');
  }
  if (current && isDeepStrictEqual(current.data, data)) log('reused alpha-proof-ids\n');
  else if (!current) log('created alpha-proof-ids\n');
  // A directory-mounted ConfigMap arrives asynchronously after seed creation.
  const deadline = now() + 180000;
  for (;;) {
    try {
      await workspaceClients[workspaces.functions](`/v1/functions/actions/${functions[0]}`, 'PATCH', { actionName: 'json-transform', prebuiltComponent: payload });
      break;
    } catch (error) {
      if (error?.code !== 'FUNCTION_NOT_ALLOWLISTED') throw error;
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error('ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT');
      await wait(Math.min(5000, remaining));
    }
  }
  return data;
}

export async function runAlphaProof(config, { journey, kube, log = () => {}, failure = () => {} }) {
  requireProofScope(config.scope);
  const rehearsal = config.journey === 'flows-rehearsal';
  const nativeOnly = config.journey === 'flows-native';
  const flows = config.journey === 'flows' || rehearsal || nativeOnly;
  const steps = nativeOnly ? nativeSteps : rehearsal ? rehearsalSteps : flows ? flowSteps : requiredSteps;
  if (!flows && config.journey !== 'python-functions') throw new Error('ALPHA_PROOF_UNKNOWN_JOURNEY');
  if (!/^[a-f0-9]{40}$/.test(config.commit ?? '') || !/^sha256:[a-f0-9]{64}$/.test(config.imageDigest ?? '')) {
    throw new Error('ALPHA_PROOF_BUILD_IDENTITY_REQUIRED');
  }
  id(config.runId);
  // Unique immutable ConfigMaps prevent a failed retry from exposing old proof.
  if (await kube.getConfigMap(config.evidenceConfigMap)) throw new Error('ALPHA_PROOF_EVIDENCE_ALREADY_EXISTS');
  const state = { firstStep: 'preflight' };
  try {
    const report = await journey(name => { if (!state.failed) state.firstStep = steps.includes(name) ? name : 'unknown-step'; }, () => { state.failed = true; });
    const incomplete = steps.find(name => report?.steps?.[name] !== 'passed');
    if (incomplete) state.firstStep = incomplete;
    else if (Object.values(report.steps).some(status => status !== 'passed')) state.firstStep = 'unknown-step';
    if (!flows) validateEvidence(report);
    const activation = value => ({ functionId: id(value.functionId), activationId: id(value.activationId),
      backend: value.backend, generation: value.generation, status: value.status });
    const evidence = flows ? { ...(nativeOnly ? flowNativeEvidence(report) : rehearsal ? flowRehearsalEvidence(report) : flowEvidence(report)), journey: config.journey, commit: config.commit,
      imageDigest: config.imageDigest, runId: config.runId, tenantId: id(report.tenantId) } : { journey: config.journey, commit: config.commit, imageDigest: config.imageDigest,
      time: report.time, runId: config.runId, tenantId: id(report.tenantId), workspaceId: id(report.workspaceId),
      namedWorkspaceId: id(report.namedWorkspaceId), steps: Object.fromEntries(requiredSteps.map(name => [name, 'passed'])),
      functions: report.functions.map(fn => ({ workload: 'json-transform', resultsMatch: true, before: activation(fn.before), after: activation(fn.after),
        sourceDigest: fn.sourceDigest, artifactDigest: fn.artifactDigest, revisionId: id(fn.revisionId) })),
      namedFunctionIds: report.namedFunctions.map(fn => id(fn.functionId)),
      namedFunctions: report.namedFunctions.map(fn => ({ functionId: id(fn.functionId), result: fn.result,
        codes: (fn.codes ?? []).map(code => safeDiagnostics.has(code) ? code : 'UNREPORTED_DIAGNOSTIC') })),
      notTested: ['production readiness', 'security qualification', 'load', 'isolation', 'egress', 'asynchronous invocation',
        'migration of named functions', 'public URL comparison', 'text-regex: Python source not published',
        'hash-sha256: Python source not published'] };
    const text = `${JSON.stringify(evidence, null, 2)}\n`;
    if ((config.secrets ?? []).some(secret => secret && text.includes(secret))) throw new Error('ALPHA_PROOF_SECRET_IN_EVIDENCE');
    await kube.createConfigMap(config.evidenceConfigMap, { 'evidence.json': text }, true);
    log(text);
    return text;
  } catch (error) {
    const code = error?.message?.split(':');
    const refusal = rehearsal && state.firstStep === 'native-refused' && code?.length === 3
      && code[0] === 'FLOW_REHEARSAL_FAILED' && code[1] === 'native-refused' && nativeRefusedCodes.has(code[2]) ? `:${code[2]}` : '';
    const control = nativeOnly && state.firstStep === 'refused' && error?.message === 'CONTROL_UNSUPPORTED_NODE_REQUIRED'
      ? ':CONTROL_UNSUPPORTED_NODE_REQUIRED' : '';
    failure(`ALPHA_PROOF_FAILED:${state.firstStep}${refusal}${control}\n`);
    throw new Error('ALPHA_PROOF_FAILED');
  }
}
