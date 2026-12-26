import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, register } from 'node:module';
import { spawnSync } from 'node:child_process';
import { runTask } from '../../apps/workflow-worker/src/activities/run-task.mjs';
import { TaskError } from '../../apps/workflow-worker/src/activities/task-context.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

// Load the source entry point with the real SDK, without depending on build output.
const workerRequire = createRequire(new URL('../../apps/workflow-worker/package.json', import.meta.url));
register('../fixtures/workflow-native-tasks-loader.mjs', import.meta.url);
const { executeTask, setActivityDeps } = await import('../../apps/workflow-worker/src/activities/index.ts');
const { ApplicationFailure } = workerRequire('@temporalio/activity');
const tenant = { tenantId: 'tenant-test', workspaceId: 'workspace-test' };
tenant.executionToken = mintExecutionToken(tenant.tenantId, tenant.workspaceId);
const context = { runId: 'run', rootRunId: 'root', nodeId: 'node', attempt: 2,
  signal: new AbortController().signal, heartbeat() {} };
const cases = [
  ['http.request', {}, 'VALIDATION_ERROR', 'http.request requires a url'],
  ['db.query', { engine: 'invalid' }, 'SCHEMA_ERROR', 'db.query unsupported engine "invalid"'],
  ['storage.put', {}, 'VALIDATION_ERROR', 'storage.put requires bucketId'],
  ['storage.get', {}, 'VALIDATION_ERROR', 'storage.get requires bucketId'],
  ['events.publish', {}, 'VALIDATION_ERROR', 'events.publish requires a topic'],
  ['email.send', {}, 'CAPABILITY_UNAVAILABLE', 'email.send is not available: no platform SMTP configuration'],
  ['llm.complete', {}, 'VALIDATION_ERROR', 'llm.complete requires a model'],
];
for (const [taskType, params, code, message] of cases) {
  test(`${taskType} preserves terminal failure through both engines`, async () => {
    setActivityDeps({});
    await assert.rejects(runTask({ taskType, params, tenant, context }), error => {
      assert.ok(error instanceof TaskError);
      assert.deepEqual([error.code, error.message, error.retryable], [code, message, false]);
      return true;
    });
    await assert.rejects(executeTask({ taskType, params, tenant, nodeId: context.nodeId }), error => {
      assert.ok(error instanceof ApplicationFailure);
      assert.deepEqual([error.type, error.message, error.nonRetryable], [code, message, true]);
      return true;
    });
  });
}
test('native unknown task fails instead of returning an execution placeholder', async () => {
  for (const scope of [undefined, tenant]) {
    await assert.rejects(runTask({ taskType: 'unknown', tenant: scope, context }),
      { code: 'UNKNOWN_TASK_TYPE', retryable: false });
  }
});
test('catalog, seven task types and dependency wiring load when Temporal imports throw', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { register } from 'node:module';
    register('./tests/fixtures/workflow-native-tasks-loader.mjs', {
      parentURL: import.meta.url, data: { forbidTemporal: true },
    });
    const { resolveActivity } = await import('./apps/workflow-worker/src/activities/index.mjs');
    for (const name of ${JSON.stringify(cases.map(c => c[0]))}) resolveActivity(name);
    const { wireActivityDeps } = await import('./apps/workflow-worker/src/worker-deps.mjs');
    const wired = await wireActivityDeps();
    if (typeof wired.deps.executeLlmComplete !== 'function') throw new Error('missing wiring');
    await wired.close();
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

const transient = Object.assign(new Error('upstream unavailable'), { code: 'ECONNRESET' });
const rejectUpstream = async () => { throw transient; };
for (const [taskType, params, deps, code, message] of [
  ['http.request', { url: 'https://example.com' }, { http: rejectUpstream,
    resolver: async () => [{ address: '93.184.216.34', family: 4 }], dispatcherFactory: async () => ({}) },
    'UPSTREAM_UNAVAILABLE', transient.message],
  ['db.query', {}, { pgRegistry: {}, executePostgresData: rejectUpstream }, 'UPSTREAM_UNAVAILABLE', transient.message],
  ['storage.put', { bucketId: 'bucket', objectKey: 'key', body: '' }, { http: rejectUpstream }, 'UPSTREAM_UNAVAILABLE', transient.message],
  ['storage.get', { bucketId: 'bucket', objectKey: 'key' }, { http: rejectUpstream }, 'UPSTREAM_UNAVAILABLE', transient.message],
  ['events.publish', { topic: 'topic', messages: [{}] }, { executeEvents: rejectUpstream }, 'UPSTREAM_UNAVAILABLE', transient.message],
  ['llm.complete', { model: 'model' }, { executeLlmComplete: rejectUpstream }, 'UPSTREAM_UNAVAILABLE', transient.message],
]) {
  test(`${taskType} preserves transient retry settings through both engines`, async () => {
    setActivityDeps(deps);
    await assert.rejects(runTask({ taskType, params, tenant, context }, deps),
      { code, message, retryable: true });
    await assert.rejects(executeTask({ taskType, params, tenant, nodeId: context.nodeId }), error => {
      assert.ok(error instanceof ApplicationFailure);
      assert.deepEqual([error.type, error.message, error.nonRetryable], [code, message, false]);
      return true;
    });
  });
}

test('native context supplies stable LLM invocation identity across attempts', async () => {
  const seen = [];
  for (const attempt of [1, 2]) {
    await runTask({ taskType: 'llm.complete', params: { model: 'model' }, tenant,
      context: { ...context, attempt } }, {
      executeLlmComplete: async request => { seen.push(request.invocation); return { content: 'done' }; },
    });
  }
  assert.deepEqual(seen, [1, 2].map(attempt => ({ executionId: 'root', runId: 'run',
    nodeId: 'node', activityId: 'node', attempt })));
});

test('Temporal supplies context, cancellation and heartbeat at its entry point', async () => {
  const { MockActivityEnvironment } = workerRequire('@temporalio/testing');
  const { resolveActivity } = await import('../../apps/workflow-worker/src/activities/catalog.mjs');
  const entry = resolveActivity('llm.complete');
  const original = entry.activity;
  let supplied;
  entry.activity = async (input, deps) => { supplied = input.context; return original(input, deps); };
  setActivityDeps({ executeLlmComplete: async () => ({ content: 'done' }) });
  const env = new MockActivityEnvironment({ workflowExecution: { workflowId: 'workflow', runId: 'run' },
    activityId: 'activity', attempt: 3 });
  const beats = [];
  env.on('heartbeat', details => beats.push(details));
  try {
    await env.run(executeTask, { taskType: 'llm.complete', params: { model: 'model' }, tenant, nodeId: 'node' });
    assert.deepEqual([supplied.runId, supplied.rootRunId, supplied.nodeId, supplied.attempt],
      ['run', 'run', 'node', 3]);
    assert.ok(supplied.signal instanceof AbortSignal);
    supplied.heartbeat('checkpoint');
    assert.deepEqual(beats, ['checkpoint']);
  } finally { entry.activity = original; }
});

test('Temporal preserves the unregistered task echo while native rejects it', async () => {
  const input = { taskType: 'noop-a', params: { marker: 'echo' },
    tenant: { tenantId: 'tenant-test' }, nodeId: 'node' };
  assert.deepEqual(await executeTask(input), { nodeId: 'node', taskType: 'noop-a',
    output: { executed: true, taskType: 'noop-a', params: { marker: 'echo' } } });
  await assert.rejects(runTask(input), { code: 'UNKNOWN_TASK_TYPE', retryable: false });
});

for (const name of ['mintCronExecutionToken', 'mintCronExecutionTokenRef']) {
  test(`${name} preserves non-retryable mint failures on Temporal`, async () => {
    const { MockActivityEnvironment } = workerRequire('@temporalio/testing');
    const activities = await import('../../apps/workflow-worker/src/activities/index.ts');
    const cron = await import('../../apps/workflow-worker/src/activities/cron-execution-token.mjs');
    const savedMode = process.env.NODE_ENV;
    const savedSecret = process.env.FLOW_EXECUTION_TOKEN_SECRET;
    let writes = 0;
    const deps = {
      describeWorkflow: async () => ({ startTime: new Date(),
        searchAttributes: { TemporalScheduledById: ['tenant-test:workspace-test:flow-test'] } }),
      executionCredentials: { sweep: async () => { writes++; }, insert: async () => { writes++; } },
    };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.FLOW_EXECUTION_TOKEN_SECRET;
      setActivityDeps(deps);
      const input = { tenant: { ...tenant, flowId: 'flow-test' } };
      for (const activity of [activities[name], args => cron[name](args, deps)]) {
        const env = new MockActivityEnvironment();
        await assert.rejects(env.run(activity, input), error => {
          assert.ok(error instanceof ApplicationFailure);
          assert.deepEqual([error.type, error.message, error.nonRetryable],
            ['EXECUTION_TOKEN_SECRET_UNCONFIGURED', 'FLOW_EXECUTION_TOKEN_SECRET is not configured', true]);
          return true;
        });
      }
      assert.equal(writes, 0);
    } finally {
      if (savedMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedMode;
      if (savedSecret === undefined) delete process.env.FLOW_EXECUTION_TOKEN_SECRET;
      else process.env.FLOW_EXECUTION_TOKEN_SECRET = savedSecret;
      setActivityDeps({});
    }
  });
}

for (const [taskType, params] of [
  ['http.request', { url: 'https://example.com' }],
  ['storage.put', { bucketId: 'bucket', objectKey: 'key', body: '' }],
  ['storage.get', { bucketId: 'bucket', objectKey: 'key' }],
]) {
  test(`${taskType} on Temporal finishes when the worker shuts down during its call`, async () => {
    const { MockActivityEnvironment } = workerRequire('@temporalio/testing');
    let called, release, callSignal;
    const inFlight = new Promise(resolve => { called = resolve; });
    // Fetch-like: the call rejects if the signal it was given aborts.
    const http = (url, { signal }) => new Promise((resolve, reject) => {
      callSignal = signal;
      const abort = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      signal?.addEventListener('abort', abort, { once: true });
      release = () => resolve(new Response('{"contentBase64":""}'));
      called();
    });
    setActivityDeps({ http, resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      dispatcherFactory: async () => ({}) });
    try {
      const env = new MockActivityEnvironment();
      const outcome = env.run(executeTask, { taskType, params, tenant, nodeId: 'node' })
        .then(result => ({ result }), error => ({ error }));
      await inFlight;
      env.cancel('WORKER_SHUTDOWN');
      release();
      const { result, error } = await outcome;
      assert.ifError(error);
      assert.equal(result.output.status, 'success');
      assert.notEqual(callSignal?.aborted, true);
    } finally { setActivityDeps({}); }
  });
}

// Issue #2327: the lookup failure reaches the engine with its own code, retried only on EAI_AGAIN.
for (const [lookup, retryable] of [['ENOTFOUND', false], ['EAI_AGAIN', true]]) {
  test(`http.request lookup ${lookup} reports HOST_NOT_FOUND with retryable ${retryable} on both engines`, async () => {
    const deps = { resolver: async () => { throw Object.assign(new Error(lookup), { code: lookup }); },
      http: async () => assert.fail('nothing must be sent') };
    const reports = [], lines = [];
    const task = { ...tenant, type: 'http.request', input: { url: 'https://missing.invalid/private-path' },
      runId: 'run', rootRunId: 'root', operationId: 'node', attemptId: 'attempt', fencingToken: '1',
      expectedRevision: '0', leaseUntil: new Date(Date.now() + 5000).toISOString() };
    await executeNativeTask({ scope: { tenantId: tenant.tenantId, workspaceId: tenant.workspaceId }, task, deps, config: {},
      store: { owns: async () => true, credential: async () => tenant.executionToken },
      engine: async (scope, operation, body) => { if (operation !== 'begin') reports.push([operation, body.error]); return { accepted: true }; },
      log: line => lines.push(line) });
    assert.deepEqual(reports, [['fail', { code: 'HOST_NOT_FOUND', message: 'HOST_NOT_FOUND', reason: 'HOST_NOT_FOUND', retryable }]]);
    assert.doesNotMatch(lines.join(), /missing\.invalid|private-path/);
    setActivityDeps(deps);
    await assert.rejects(executeTask({ taskType: 'http.request', params: task.input, tenant, nodeId: 'node' }), error => {
      assert.deepEqual([error.type, error.nonRetryable], ['HOST_NOT_FOUND', !retryable]);
      return true;
    });
    setActivityDeps({});
  });
}
