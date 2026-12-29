import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFunctionSettings, nativeCallOutcome } from '../../apps/control-plane/native-function-settings.mjs';
import { createBuildJob } from '../../apps/control-plane/function-builds/job.mjs';
import { builtFunctionPolicy } from '../../apps/control-plane/function-builds/upload.mjs';

for (const limits of [{ timeoutMs: 0 }, { timeoutMs: 61000 }, { memoryMb: 63 }, { memoryMb: 513 }]) {
  test(`native limits reject ${JSON.stringify(limits)}`, () => {
    assert.throws(() => nativeFunctionSettings({ limits }), { code: 'VALIDATION_ERROR' });
  });
}
test('native settings enforce the builder limits and secret-name refusal', () => {
  assert.throws(() => nativeFunctionSettings({ environment: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, 'x'])) }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => nativeFunctionSettings({ environment: { A: 'x'.repeat(4097) } }), { code: 'VALIDATION_ERROR' });
  for (const name of ['SECRET', 'PASSWORD', 'TOKEN', 'API_KEY', 'CREDENTIAL', '1invalid']) {
    assert.throws(() => nativeFunctionSettings({ environment: { [name]: 'value' } }), { code: 'SETTING_NOT_ALLOWED' });
  }
  assert.throws(() => nativeFunctionSettings({ environment: { A: 'a\0b' } }), { code: 'VALIDATION_ERROR' });
});
test('native defaults, persisted settings and installation ceilings', () => {
  assert.deepEqual(nativeFunctionSettings({}, {}, {}), { timeoutMs: 60000, memoryMb: 256, environment: {} });
  const previous = { timeout_ms: 50000, memory_mb: 512, plain_settings: { COLOR: 'blue' } };
  assert.deepEqual(nativeFunctionSettings({}, previous, { FUNCTIONS_NATIVE_MAX_TIMEOUT_MS: '10000', FUNCTIONS_NATIVE_MAX_MEMORY_MB: '128' }),
    { timeoutMs: 10000, memoryMb: 128, environment: { COLOR: 'blue' } });
});
test('the build request receives settings and its policy receives limits', async () => {
  const requests = [];
  const build = { build_id: 'bld_123', language: 'python', entrypoint: 'main', source_digest: 'sha256:abc', environment: { COLOR: 'blue' }, timeout_ms: 3000, memory_mb: 128 };
  await createBuildJob(async (method, path, body) => { requests.push({ method, path, body }); return { body: { metadata: { uid: 'uid' } } }; }, build, 'source', 'test-placeholder', { namespace: 'test', image: 'builder', uploadBase: 'https://upload' });
  const map = requests.find(request => request.path.endsWith('/configmaps')).body;
  assert.deepEqual(JSON.parse(map.data['request.json']).environment, { COLOR: 'blue' });
  assert.deepEqual(JSON.parse(map.data['request.json']).limits, { timeoutMs: 3000, memoryMb: 128 });
  assert.equal(builtFunctionPolicy(build).budgets.timeoutMs, 3000);
  assert.equal(builtFunctionPolicy(build).budgets.memoryBytes, 128 * 1048576);
});
test('worker errors remain intact and refusals are separate from user errors', () => {
  for (const [code, reason, outcome] of [['execution_failed', 'handler_failed', 'user'], ['timeout', 'deadline_exceeded', 'timeout'], ['busy', 'at_capacity', 'refused'], ['not_found', 'artifact_unavailable', 'refused'], ['execution_failed', 'internal_error', 'platform']]) {
    const worker = { code, message: 'ValueError: broken', detail: { reason } };
    const actual = nativeCallOutcome({ status: 'failure', result: worker });
    assert.equal(actual.outcome, outcome);
    assert.deepEqual(actual.error.worker, worker);
    assert.equal(actual.error.line, undefined);
    if (outcome === 'user') assert.equal(actual.error.type, 'ValueError');
  }
});

test('current public schemas describe native call metadata and 64 MiB limits', async () => {
  const { readFileSync } = await import('node:fs');
  const document = JSON.parse(readFileSync(new URL('../../apps/control-plane-executor/openapi/families/functions.openapi.json', import.meta.url)));
  const schemas = document.components.schemas;
  assert.equal(schemas.FunctionAction.properties.nativeEngine.type, 'boolean');
  assert.equal(schemas.FunctionAction.properties.nativeEngine.readOnly, true);
  assert.equal(schemas.FunctionRollbackAccepted.properties.buildId.type, 'string');
  assert.equal(schemas.FunctionExecutionLimits.properties.memoryMb.minimum, 64);
  assert.equal(schemas.FunctionActionExecutionLimits.properties.memoryMb.minimum, 64);
  assert.equal(schemas.FunctionActionExecutionConfiguration.properties.environment.additionalProperties.type, 'string');
  assert.ok(schemas.FunctionActivation.properties.status.enum.includes('refused'));
  assert.equal(schemas.FunctionActivation.properties.caller.properties.kind.type, 'string');
  assert.equal(schemas.FunctionActivation.properties.caller.properties.kind.enum, undefined);
  for (const field of ['flowId', 'runId', 'operationId', 'attemptId']) {
    assert.equal(schemas.FunctionActivation.properties.caller.properties[field].type, 'string');
  }
  assert.deepEqual(schemas.FunctionActivation.properties.outcome.enum, ['success', 'user', 'platform', 'timeout', 'refused']);
  assert.equal(schemas.FunctionActivation.properties.error.properties.line.minimum, 1);
  assert.deepEqual(schemas.FunctionActivation.properties.revisionId.type, ['string', 'null']);
});

test('512 MiB requests use the pinned worker ceiling without installation configuration', () => {
  assert.equal(nativeFunctionSettings({ limits: { memoryMb: 512 } }, {}, {}).memoryMb, 256);
  assert.equal(nativeFunctionSettings({ limits: { memoryMb: 512 } }, {}, { FUNCTIONS_NATIVE_MAX_MEMORY_MB: '512' }).memoryMb, 256);
});

const executionReasons = {
  max_runtime_exceeded: 'timeout', handler_failed: 'user', invalid_input: 'user',
  invalid_handler_result: 'user', guest_trapped: 'user', instantiation_failed: 'platform',
  artifact_rejected: 'platform', artifact_unavailable: 'refused', memory_budget_exceeded: 'user',
  fuel_exhausted: 'user', host_call_budget_exceeded: 'user', buffer_limit_exceeded: 'user',
  uncertain_side_effects: 'platform', internal_error: 'platform',
};
for (const [reason, outcome] of Object.entries(executionReasons)) {
  test(`execution failure ${reason} is classified as ${outcome}`, () => {
    assert.equal(nativeCallOutcome({ status: 'failure', result: { code: 'execution_failed', message: 'failure', detail: { reason } } }).outcome, outcome);
  });
}

test('PATCH clamps inherited limits while validating explicit limits', () => {
  assert.deepEqual(nativeFunctionSettings({ environment: { COLOR: 'red' } }, { timeout_ms: 120000, memory_mb: 12 }, {}),
    { timeoutMs: 60000, memoryMb: 64, environment: { COLOR: 'red' } });
  assert.throws(() => nativeFunctionSettings({ limits: { timeoutMs: 120000 } }, { timeout_ms: 120000 }), { code: 'VALIDATION_ERROR' });
});
test('unrelated logged tracebacks never supply the recorded error line', () => {
  const result = { status: 'failure', result: { code: 'execution_failed', message: 'ValueError: broken', detail: { reason: 'handler_failed' } },
    logs: ['Traceback (most recent call last):', '  File "main.py", line 99, in main', 'TypeError: unrelated'] };
  assert.equal(nativeCallOutcome(result).error.line, undefined);
  result.logs.push('ValueError: broken');
  assert.equal(nativeCallOutcome(result).error.line, undefined);
  result.logs.push('Traceback (most recent call last):', '  File "main.py", line 7, in main', 'ValueError: broken');
  assert.equal(nativeCallOutcome(result).error.line, 7);
});

test('Function reads advertise native controls only for the server selected runtime', async () => {
  const { FN_HANDLERS } = await import('../../apps/control-plane/fn-handlers.mjs');
  const row = { resource_id: 'fn-native', tenant_id: 'tenant', workspace_id: 'workspace', action_name: 'example', runtime: 'python:3.12' };
  const ctx = { params: { actionId: row.resource_id }, identity: { sub: 'user', tenantId: 'tenant', workspaceId: 'workspace', workspaceIds: ['workspace'], roles: ['workspace_owner'] },
    env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production' },
    store: { getFnAction: async () => row, latestFnActivation: async () => null, getFnActionVersionSummary: async () => ({}) },
    knativeRuntime: { status: () => ({ mode: 'knative', state: 'ready' }), canServeWorkloads: () => true },
  };
  assert.equal((await FN_HANDLERS.fnActionDetail(ctx)).body.nativeEngine, true);
  assert.equal((await FN_HANDLERS.fnActionDetail({ ...ctx, env: {} })).body.nativeEngine, undefined);
  row.runtime = 'python:3.11';
  assert.equal((await FN_HANDLERS.fnActionDetail(ctx)).body.nativeEngine, undefined);
});

test('plain settings accept mixed-case identifiers and enforce per-value and combined byte boundaries', () => {
  const environment = { lower: 'é'.repeat(2048), _Name2: 'x'.repeat(4096) };
  assert.deepEqual(nativeFunctionSettings({ environment }).environment, environment);
  const full = Object.fromEntries(['A', 'B', 'C', 'D'].map(name => [name, 'x'.repeat(4096)]));
  assert.deepEqual(nativeFunctionSettings({ environment: full }).environment, full);
  assert.throws(() => nativeFunctionSettings({ environment: { ...full, E: 'x' } }), { code: 'VALIDATION_ERROR' });
});

for (const name of ['db_password', 'apiToken', 'Secret', 'aws_secret_access_key']) test(`plain settings reject secret-like name ${name}`, () => {
  assert.throws(() => nativeFunctionSettings({ environment: { [name]: 'value' } }), { code: 'SETTING_NOT_ALLOWED' });
});
