import { runFlowStaging } from '../tests/support/flow-alpha-staging.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createKubernetesApi } from '../apps/control-plane/kubernetes-api.mjs';
import { seedAlphaProof, runAlphaProof, requireProofScope } from './lib/alpha-proof.mjs';
import { runStaging } from '../tests/support/python-alpha-staging.mjs';

const required = (env, name) => {
  if (!env[name]) throw new Error('ALPHA_PROOF_SETTING_REQUIRED');
  return env[name];
};
const endpoint = value => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('ALPHA_PROOF_HTTPS_REQUIRED');
  return url;
};
export function jsonClient(base, headers, fetchImpl = fetch) {
  endpoint(base);
  return async (path, method = 'GET', body) => {
    let response;
    try {
      response = await fetchImpl(new URL(path, base), { method, headers: { ...headers, 'content-type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(180000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error('ALPHA_PROOF_TRANSPORT_FAILED'); }
    if (response.status === 404) return null;
    if (!response.ok) {
      // Preserve only the admission diagnostic needed for ConfigMap propagation.
      let code;
      try { code = (await response.json())?.code; } catch { /* Discard untrusted response bodies. */ }
      const error = new Error('ALPHA_PROOF_API_FAILED');
      if (code === 'FUNCTION_NOT_ALLOWLISTED') error.code = code;
      throw error;
    }
    try { return await response.json(); } catch { throw new Error('ALPHA_PROOF_RESPONSE_INVALID'); }
  };
}

export function resolveFlowIds(ids, settings = {}) {
  for (const key of ['nativeFlowId', 'refusedFlowId', 'functionId']) {
    if (!ids.flows?.[key] || (settings[key] !== undefined && settings[key] !== ids.flows[key])) {
      throw new Error('ALPHA_PROOF_FLOW_IDS_MISMATCH');
    }
  }
  return { ...settings, ...ids.flows };
}

async function execute(argv, env, services) {
  // Refuse scope and journey before opening any mounted file or contacting APIs.
  requireProofScope(env.ALPHA_PROOF_SCOPE);
  const [command, journeyName] = argv;
  if (!['seed', 'run'].includes(command)) throw new Error('ALPHA_PROOF_COMMAND_UNKNOWN');
  if (command === 'run' && !['python-functions', 'flows'].includes(journeyName)) throw new Error('ALPHA_PROOF_UNKNOWN_JOURNEY');
  if (command === 'run' && journeyName === 'flows' && env.FLOWS_NATIVE_ALPHA !== 'true') throw new Error('ALPHA_NOT_ENABLED');
  const read = services.readFile ?? readFile;
  const file = async (env, name) => (await read(required(env, name), 'utf8')).trim();
  const fetchImpl = services.fetch ?? fetch;
  const client = (base, headers) => jsonClient(base, headers, fetchImpl);
  const kube = await (services.createKubernetesApi ?? createKubernetesApi)(env);
  if (kube.namespace !== 'in-falcone-staging') throw new Error('ALPHA_PROOF_NAMESPACE_REFUSED');
  const config = { scope: env.ALPHA_PROOF_SCOPE, idsConfigMap: required(env, 'ALPHA_PROOF_IDS_CONFIGMAP') };
  const log = services.log ?? (text => process.stdout.write(text));
  const base = required(env, 'FUNCTIONS_MIGRATION_API_URL');
  if (command === 'seed') {
    config.invokerSecret = await read(required(env, 'ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE'), 'utf8');
    if (!/^[a-f0-9]{64}(?![\s\S])/.test(config.invokerSecret)) throw new Error('ALPHA_PROOF_INVOKER_SECRET_REQUIRED');
    config.fetcherSecret = await read(required(env, 'ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE'), 'utf8');
    if (!/^[a-f0-9]{64}(?![\s\S])/.test(config.fetcherSecret)) throw new Error('ALPHA_PROOF_FETCHER_SECRET_REQUIRED');
    config.componentDigest = required(env, 'ALPHA_PROOF_COMPONENT_OCI_DIGEST');
    config.componentRequest = fetchImpl;
    const platform = JSON.parse(await read(required(env, 'ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE'), 'utf8'));
    const sensitive = [platform.password, config.invokerSecret, config.fetcherSecret];
    let platformToken, expiresAt = 0;
    const api = async (...args) => {
      if (!platformToken || Date.now() >= expiresAt - 30000) {
        const login = await client(base, {})('/v1/auth/login-sessions', 'POST', platform);
        platformToken = login?.tokenSet?.accessToken;
        if (!platformToken) throw new Error('ALPHA_PROOF_OPERATOR_AUTH_FAILED');
        expiresAt = Date.parse(login.tokenSet.expiresAt) || Date.now() + 300000;
        sensitive.push(platformToken);
      }
      return client(base, { authorization: `Bearer ${platformToken}` })(...args);
    };
    const baoToken = await file(env, 'ALPHA_PROOF_BAO_TOKEN_FILE');
    const baoApi = client(required(env, 'ALPHA_PROOF_BAO_URL'), { 'X-Vault-Token': baoToken });
    config.baoPath = required(env, 'ALPHA_PROOF_BAO_PATH');
    if (!/^[a-zA-Z0-9/_-]+$/.test(config.baoPath) || config.baoPath.split('/').includes('..')) throw new Error('ALPHA_PROOF_BAO_PATH_INVALID');
    const bao = {
      get: async path => (await baoApi(`/v1/${path}`))?.data?.data ?? null,
      create: (path, data) => baoApi(`/v1/${path}`, 'POST', { options: { cas: 0 }, data }),
    };
    sensitive.push(baoToken);
    config.secrets = sensitive;
    return seedAlphaProof(config, { api, bao, kube, log });
  }
  const ids = JSON.parse((await kube.getConfigMap(config.idsConfigMap)).data['ids.json']);
  const settings = JSON.parse(await read(required(env, 'ALPHA_PROOF_SETTINGS_FILE'), 'utf8'));
  const flowSettings = journeyName === 'flows' ? resolveFlowIds(ids, settings.flows) : undefined;
  const secrets = JSON.parse(await read(required(env, 'ALPHA_PROOF_CREDENTIALS_FILE'), 'utf8'));
  const sensitive = Object.values(secrets).flatMap(value => Object.values(value));
  const operatorToken = async name => {
    const credential = secrets[name];
    if (!credential) throw new Error('ALPHA_PROOF_CREDENTIAL_REQUIRED');
    endpoint(credential.tokenEndpoint);
    let response;
    try {
      response = await fetchImpl(credential.tokenEndpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: credential.clientId, client_secret: credential.clientSecret }) });
    } catch { throw new Error('ALPHA_PROOF_OPERATOR_AUTH_FAILED'); }
    if (!response.ok) throw new Error('ALPHA_PROOF_OPERATOR_AUTH_FAILED');
    const result = await response.json();
    if (!result.access_token) throw new Error('ALPHA_PROOF_OPERATOR_AUTH_FAILED');
    sensitive.push(result.access_token);
    return result.access_token;
  };
  const flows = journeyName === 'flows';
  const runEnv = { ...env, DATABASE_URL: await file(env, 'ALPHA_PROOF_DATABASE_URL_FILE'),
    ...(flows ? { FLOW_ALPHA_OPERATOR_TOKEN: await operatorToken('flows'),
      FLOW_ALPHA_API_TOKEN: await operatorToken('flows-test'), FLOW_ALPHA_API_URL: base } : {
      ALPHA_PROOF_API_URL: base,
      FUNCTIONS_MIGRATION_OPERATOR_TOKEN: await operatorToken('functions'),
      FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN: await operatorToken('dry-run') }),
    FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: ids.allowList.join(','),
    ALPHA_PROOF_TENANT_ID: ids.tenantId, ALPHA_PROOF_WORKSPACE_ID: ids.workspaceId,
    ALPHA_PROOF_FLOWS_WORKSPACE_ID: ids.flowsWorkspaceId ?? '', ALPHA_PROOF_NAMED_WORKSPACE_ID: ids.namedWorkspaceId,
    ALPHA_PROOF_REFUSED_FLOW_ID: ids.flows?.refusedFlowId ?? '',
    ALPHA_PROOF_FUNCTION_IDS: ids.functions.map(fn => fn.functionId).join(','),
    ALPHA_PROOF_NAMED_FUNCTION_IDS: ids.namedFunctionIds.join(',') };
  Object.assign(config, { journey: journeyName, commit: required(env, 'ALPHA_PROOF_COMMIT'),
    imageDigest: required(env, 'ALPHA_PROOF_IMAGE_DIGEST'), runId: required(env, 'ALPHA_PROOF_RUN_ID'),
    evidenceConfigMap: required(env, 'ALPHA_PROOF_EVIDENCE_CONFIGMAP') });
  sensitive.push(runEnv.DATABASE_URL, decodeURIComponent(new URL(runEnv.DATABASE_URL).password));
  config.secrets = sensitive;
  return runAlphaProof(config, { kube, log, failure: services.failure ?? (text => process.stderr.write(text)),
    journey: (onStep, onFailure) => flows
      ? (services.runFlowStaging ?? runFlowStaging)({ ...flowSettings, tenantId: ids.tenantId,
        workspaceId: ids.flowsWorkspaceId, commit: config.commit }, runEnv, { inMemory: true, onStep, onFailure })
      : (services.runStaging ?? runStaging)({ ...settings, ...ids, commit: config.commit,
      reuseSeededComponent: true, functions: ids.functions.map(fn => ({ ...settings.functions?.find(item => item.workload === fn.workload), ...fn })) },
    runEnv, { inMemory: true, onStep, onFailure, operatorToken }),
  });
}

const publicErrors = new Set(['ALPHA_PROOF_SCOPE_REFUSED:missing: only falcone-staging is permitted',
  'ALPHA_PROOF_SCOPE_REFUSED:production: only falcone-staging is permitted',
  'ALPHA_PROOF_SCOPE_REFUSED:unsupported: only falcone-staging is permitted',
  'ALPHA_PROOF_UNKNOWN_JOURNEY', 'ALPHA_PROOF_NAMESPACE_REFUSED',
  'ALPHA_NOT_ENABLED', 'ALPHA_PROOF_FAILED', 'ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT']);

export async function main(argv = process.argv.slice(2), env = process.env, services = {}) {
  try { return await execute(argv, env, services); }
  catch (error) {
    // Sanitize the exported entry point too: a TAP caller must not serialize raw
    // JSON parser, transport, database or assertion errors containing credentials.
    throw new Error(publicErrors.has(error?.message) ? error.message : 'ALPHA_PROOF_COMMAND_FAILED');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
