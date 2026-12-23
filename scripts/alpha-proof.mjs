import { runFlowStaging } from '../tests/support/flow-alpha-staging.mjs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createKubernetesApi } from '../apps/control-plane/kubernetes-api.mjs';
import { seedAlphaProof, runAlphaProof, requireProofScope } from './lib/alpha-proof.mjs';
import { runPythonAlphaProof } from './lib/python-alpha-proof.mjs';
import { runStaging } from '../tests/support/python-alpha-staging.mjs';

const required = (env, name) => {
  if (!env[name]) throw new Error(`ALPHA_PROOF_SETTING_REQUIRED:${name}`);
  return env[name];
};
const endpoint = value => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('ALPHA_PROOF_HTTPS_REQUIRED');
  return url;
};
export function jsonClient(base, headers, fetchImpl = fetch) {
  const target = endpoint(base);
  return async (path, method = 'GET', body) => {
    let response;
    try {
      response = await fetchImpl(new URL(path, base), { method, headers: { ...headers, 'content-type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(180000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (error) {
      const cause = transportCodes.has(error?.cause?.code) ? error.cause.code : 'UNKNOWN';
      throw new Error(`ALPHA_PROOF_TRANSPORT_FAILED:${target.host}:${cause}`);
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      // Preserve only a bounded platform error code; discard all other response data.
      let code;
      try { code = (await response.json())?.code; } catch { /* Discard untrusted response bodies. */ }
      const segment = new URL(path, base).pathname.split('/').filter(Boolean).slice(0, 2).join('/');
      const route = /^v1\/[a-z-]+$/.test(segment) ? `/${segment}` : '/';
      const suffix = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) && !/[\r\n]/.test(code) ? `:${code}` : '';
      const error = new Error(`ALPHA_PROOF_API_FAILED:${response.status}:${route}${suffix}`);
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
  if (command === 'run' && !['python-functions', 'flows', 'flows-rehearsal', 'flows-native'].includes(journeyName)) throw new Error('ALPHA_PROOF_UNKNOWN_JOURNEY');
  if (command === 'run' && ['flows', 'flows-rehearsal', 'flows-native'].includes(journeyName) && env.FLOWS_NATIVE_ALPHA !== 'true') throw new Error('ALPHA_NOT_ENABLED');
  const read = services.readFile ?? readFile;
  const file = async (env, name) => (await read(required(env, name), 'utf8')).trim();
  const fetchImpl = services.fetch ?? fetch;
  const client = (base, headers) => jsonClient(base, headers, fetchImpl);
  const log = services.log ?? (text => process.stdout.write(text));
  if (command === 'seed') log('ALPHA_SEED_PHASE:KUBERNETES\n');
  const kube = await (services.createKubernetesApi ?? createKubernetesApi)(env);
  if (kube.namespace !== 'in-falcone-staging') throw new Error('ALPHA_PROOF_NAMESPACE_REFUSED');
  const config = { scope: env.ALPHA_PROOF_SCOPE, idsConfigMap: required(env, 'ALPHA_PROOF_IDS_CONFIGMAP') };
  const base = required(env, 'FUNCTIONS_MIGRATION_API_URL');
  const credentialToken = async (credential, sensitive) => {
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
  if (command === 'seed') {
    log('ALPHA_SEED_PHASE:OPERATOR_LOGIN\n');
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
        log('ALPHA_SEED_PHASE:OPERATOR_LOGIN\n');
        const login = await client(base, {})('/v1/auth/login-sessions', 'POST', platform);
        platformToken = login?.tokenSet?.accessToken;
        if (!platformToken) throw new Error('ALPHA_PROOF_OPERATOR_AUTH_FAILED');
        expiresAt = Date.parse(login.tokenSet.expiresAt) || Date.now() + 300000;
        sensitive.push(platformToken);
      }
      return client(base, { authorization: `Bearer ${platformToken}` })(...args);
    };
    log('ALPHA_SEED_PHASE:OPENBAO\n');
    const baoToken = await file(env, 'ALPHA_PROOF_BAO_TOKEN_FILE');
    const baoApi = client(required(env, 'ALPHA_PROOF_BAO_URL'), { 'X-Vault-Token': baoToken });
    config.baoPath = required(env, 'ALPHA_PROOF_BAO_PATH');
    if (!/^[a-zA-Z0-9/_-]+$/.test(config.baoPath) || config.baoPath.split('/').includes('..')) throw new Error('ALPHA_PROOF_BAO_PATH_INVALID');
    const bao = {
      get: async path => {
        log('ALPHA_SEED_PHASE:OPENBAO\n');
        return (await baoApi(`/v1/${path}`))?.data?.data ?? null;
      },
      create: (path, data) => baoApi(`/v1/${path}`, 'POST', { options: { cas: 0 }, data }),
    };
    sensitive.push(baoToken);
    config.secrets = sensitive;
    const workspaceApi = credential => {
      return async (...args) => {
        const token = await credentialToken(credential, sensitive);
        return client(base, { authorization: `Bearer ${token}` })(...args);
      };
    };
    return seedAlphaProof(config, { api, workspaceApi, bao, kube, log });
  }
  const ids = JSON.parse((await kube.getConfigMap(config.idsConfigMap)).data['ids.json']);
  const settings = JSON.parse(await read(required(env, 'ALPHA_PROOF_SETTINGS_FILE'), 'utf8'));
  const flowSettings = ['flows', 'flows-rehearsal', 'flows-native'].includes(journeyName) ? resolveFlowIds(ids, settings.flows) : undefined;
  const secrets = JSON.parse(await read(required(env, 'ALPHA_PROOF_CREDENTIALS_FILE'), 'utf8'));
  const sensitive = Object.values(secrets).flatMap(value => Object.values(value));
  const operatorToken = async name => {
    const credential = secrets[name];
    if (!credential) throw new Error('ALPHA_PROOF_CREDENTIAL_REQUIRED');
    return credentialToken(credential, sensitive);
  };
  const flows = ['flows', 'flows-rehearsal', 'flows-native'].includes(journeyName);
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
  return (flows ? runAlphaProof : runPythonAlphaProof)(config, { kube, log, failure: services.failure ?? (text => process.stderr.write(text)),
    journey: (onStep, onFailure) => flows
      ? (services.runFlowStaging ?? runFlowStaging)({ ...flowSettings, tenantId: ids.tenantId,
        workspaceId: ids.flowsWorkspaceId, commit: config.commit }, runEnv, { inMemory: true, onStep, onFailure, ...(journeyName === 'flows-rehearsal' ? { rehearsal: true } : {}), ...(journeyName === 'flows-native' ? { nativeOnly: true } : {}) })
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

const transportCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UND_ERR_CONNECT_TIMEOUT', 'UNKNOWN']);
const fixedErrors = new Set([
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
]);
const settingNames = new Set([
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
]);
const kubeErrors = new Set(['KUBE_CONFIG_UNAVAILABLE', 'KUBE_RESPONSE_INVALID', 'KUBE_REQUEST_FAILED', 'KUBE_DRAIN_TIMEOUT']);
function publicError(error) {
  if (typeof error?.code === 'string' && !/[\r\n]/.test(error.code)
    && (kubeErrors.has(error.code) || /^KUBE_HTTP_[1-5][0-9]{2}$/.test(error.code))) return error.code;
  const message = error?.message;
  if (publicErrors.has(message) || fixedErrors.has(message)) return message;
  if (typeof message !== 'string' || /[\r\n]/.test(message)) return 'ALPHA_PROOF_COMMAND_FAILED';
  if (message.startsWith('ALPHA_PROOF_SETTING_REQUIRED:') && settingNames.has(message.slice('ALPHA_PROOF_SETTING_REQUIRED:'.length))) return message;
  if (/^ALPHA_PROOF_API_FAILED:[1-5][0-9]{2}:\/(?:v1\/[a-z-]+)?(?::[A-Z][A-Z0-9_]{1,63})?$/.test(message)) return message;
  const transport = /^ALPHA_PROOF_TRANSPORT_FAILED:((?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?):([A-Z_]+)$/.exec(message);
  if (transport && transportCodes.has(transport[2])) return message;
  if (/^STAGING_API_HTTP_[1-5][0-9]{2}(?::(?:FUNCTION_NOT_ALLOWLISTED|FORBIDDEN|NO_ROUTE|ALPHA_NOT_ENABLED)?)?$/.test(message)) return message;
  return 'ALPHA_PROOF_COMMAND_FAILED';
}

export async function main(argv = process.argv.slice(2), env = process.env, services = {}) {
  try { return await execute(argv, env, services); }
  catch (error) {
    // Sanitize the exported entry point too: a TAP caller must not serialize raw
    // JSON parser, transport, database or assertion errors containing credentials.
    throw new Error(publicError(error));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
