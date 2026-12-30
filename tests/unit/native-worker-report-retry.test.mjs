import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createEngineClient, createNativeWorker, executeNativeTask } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

test('completed function step retries identical reports after two connection failures without rerunning the step', { timeout: 10000 }, async t => {
  const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
  const task = {
    ...scope, type: 'functions.invoke', target: 'example-function', input: {},
    runId: 'run-a', rootRunId: 'run-a', operationId: 'operation-a',
    attemptId: 'attempt-a', fencingToken: '1', expectedRevision: '0',
    leaseUntil: new Date(Date.now() + 30000).toISOString(), ambiguous: false,
  };
  const config = {
    engineOrigin: 'http://127.0.0.1', invokeOrigin: 'http://127.0.0.1',
    requestTimeoutMs: 1000, graceMs: 2000, excludeFunctions: [],
  };
  const reports = [];
  let executions = 0;
  let completionAccepted = false;
  const output = { activationId: 'activation-a', status: 'success', result: { done: true }, error: null };
  const controller = new AbortController();
  t.after(() => controller.abort());

  // Inject transport responses: no request reaches a host or a Functions worker.
  const engine = createEngineClient(config, () => '', async (url, options) => {
    const operation = new URL(url).pathname.split('/').at(-1);
    if (operation === 'complete') {
      reports.push(options.body);
      if (reports.length <= 2) throw new TypeError('Connection lost while engine restarts');
      completionAccepted = true;
      return Response.json({ accepted: true });
    }
    assert.ok(['begin', 'heartbeat'].includes(operation), `Unexpected engine operation: ${operation}`);
    return Response.json({ accepted: true, leaseUntil: new Date(Date.now() + 30000).toISOString() });
  });

  await executeNativeTask({
    scope, task, config, engine, assertion: () => '', signal: controller.signal,
    store: { owns: async () => true, credential: async () => undefined },
    run: async () => { executions += 1; return output; },
  });

  assert.equal(executions, 1, 'The completed function step must never run again to recover its report');
  assert.equal(reports.length, 3, 'Completion must be reported again after each connection failure until the engine accepts it');
  assert.ok(completionAccepted, 'The task must end only after the recovered engine accepts the completion');
  const expectedReport = {
    runId: task.runId, operationId: task.operationId, attemptId: task.attemptId,
    fencingToken: task.fencingToken, expectedRevision: task.expectedRevision, output,
  };
  for (const report of reports) {
    assert.equal(report, reports[0], 'Every retry must preserve the identical report body');
    assert.deepEqual(JSON.parse(report), expectedReport);
  }
});

function retryFixture(t, { leaseMs = 30000, ambiguous = false, failStep = false, report, heartbeat } = {}) {
  const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
  const task = { ...scope, type: 'functions.invoke', target: 'example-function', input: {},
    runId: 'run-a', rootRunId: 'run-a', operationId: 'operation-a', attemptId: 'attempt-a',
    fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + leaseMs).toISOString(), ambiguous };
  const config = { engineOrigin: 'http://127.0.0.1', invokeOrigin: 'http://127.0.0.1',
    requestTimeoutMs: 1000, graceMs: 100, concurrency: 1, workspaceConcurrency: 1, excludeFunctions: [] };
  const reports = [], heartbeats = [];
  let executions = 0, claimed = false;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const engine = createEngineClient(config, () => '', async (url, options) => {
    const operation = new URL(url).pathname.split('/').at(-1);
    if (operation === 'claim') {
      if (claimed) return Response.json(null);
      claimed = true;
      return Response.json(task);
    }
    if (operation === 'complete' || operation === 'fail') {
      reports.push({ operation, body: options.body, at: Date.now() });
      return report(reports.length, operation);
    }
    if (operation === 'heartbeat') {
      heartbeats.push(Date.now());
      if (heartbeat) return heartbeat();
    } else assert.equal(operation, 'begin');
    return Response.json({ accepted: true, leaseUntil: new Date(Date.now() + leaseMs).toISOString() });
  });
  const options = { scope, task, config, engine, assertion: () => '', signal: controller.signal,
    store: { owns: async () => true, credential: async () => undefined, scopes: async () => [scope] },
    log: () => {}, run: async () => { executions++; if (failStep) throw Error('Step failed'); return { done: true }; } };
  return { options, reports, heartbeats, executions: () => executions,
    execute: () => executeNativeTask(options) };
}

function assertIdenticalReports(fixture, count, operation = 'complete') {
  assert.equal(fixture.reports.length, count);
  for (const report of fixture.reports) {
    assert.equal(report.operation, operation);
    assert.equal(report.body, fixture.reports[0].body);
    const body = JSON.parse(report.body);
    for (const key of ['attemptId', 'fencingToken', 'expectedRevision']) {
      assert.equal(body[key], fixture.options.task[key]);
    }
  }
}

test('503 completion responses retry identical reports without rerunning the step', { timeout: 10000 }, async t => {
  const fixture = retryFixture(t, { report: n => n <= 2 ? new Response(null, { status: 503 }) : Response.json({ accepted: true }) });
  await fixture.execute();
  assert.equal(fixture.executions(), 1);
  assertIdenticalReports(fixture, 3);
});

for (const status of [409, 400, 'refused']) {
  test(`${status} completion response ends reporting after one attempt`, { timeout: 10000 }, async t => {
    const fixture = retryFixture(t, { report: () => status === 'refused'
      ? Response.json({ accepted: false }) : new Response(null, { status }) });
    await fixture.execute();
    await delay(300);
    assert.equal(fixture.executions(), 1);
    assertIdenticalReports(fixture, 1);
  });
}

test('lost completion answer followed by refusal ends the task without error', { timeout: 10000 }, async t => {
  let applied = 0;
  const fixture = retryFixture(t, { report: n => {
    if (n === 1) { applied++; throw new TypeError('Answer lost after commit'); }
    return Response.json({ accepted: false });
  } });
  await assert.doesNotReject(fixture.execute());
  await delay(300);
  assert.equal(applied, 1);
  assert.equal(fixture.executions(), 1);
  assertIdenticalReports(fixture, 2);
});

test('engine outage ends reports at lease expiry when heartbeats also fail', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  t.mock.method(Math, 'random', () => 1);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const fixture = retryFixture(t, { leaseMs: 600,
    report: () => { throw new TypeError('Engine unavailable'); },
    heartbeat: () => { throw new TypeError('Engine unavailable'); } });
  const execution = fixture.execute();
  await flush();
  // Advance retries and heartbeats without letting transport setup straddle expiry.
  for (let elapsed = 0; elapsed < 600; elapsed += 25) {
    t.mock.timers.tick(25);
    await flush();
  }
  await execution;
  const count = fixture.reports.length;
  assert.ok(count >= 2);
  assert.ok(fixture.heartbeats.length > 0);
  const expiry = Date.parse(fixture.options.task.leaseUntil);
  assert.ok(fixture.reports.every(report => report.at < expiry));
  t.mock.timers.tick(350);
  await flush();
  assert.equal(fixture.reports.length, count);
  assert.equal(fixture.executions(), 1);
});

test('shutdown during report retries drains within grace and stops further reports', { timeout: 10000 }, async t => {
  let firstReport;
  const started = new Promise(resolve => { firstReport = resolve; });
  const fixture = retryFixture(t, { report: () => { firstReport(); throw new TypeError('Engine unavailable'); } });
  const worker = createNativeWorker(fixture.options);
  t.after(() => worker.stop());
  await started;
  const stoppedAt = Date.now();
  worker.stop();
  await Promise.race([worker.done, delay(fixture.options.config.graceMs + 100).then(() => { throw Error('Shutdown exceeded grace'); })]);
  assert.ok(Date.now() - stoppedAt <= fixture.options.config.graceMs + 100);
  const count = fixture.reports.length;
  await delay(350);
  assert.equal(fixture.reports.length, count);
  assert.equal(fixture.executions(), 1);
});

for (const ambiguous of [false, true]) {
  test(`${ambiguous ? 'ambiguous task' : 'failed step'} retries identical failure reports`, { timeout: 10000 }, async t => {
    const fixture = retryFixture(t, { ambiguous, failStep: true, report: n => {
      if (n <= 2) throw new TypeError('Engine unavailable');
      return Response.json({ accepted: true });
    } });
    await fixture.execute();
    assertIdenticalReports(fixture, 3, 'fail');
    assert.equal(fixture.executions(), ambiguous ? 0 : 1);
    assert.equal(JSON.parse(fixture.reports[0].body).error.code, ambiguous ? 'AMBIGUOUS_INVOKE' : 'TASK_FAILED');
  });
}

test('heartbeats renew the lease while completion retries beyond its original expiry', { timeout: 10000 }, async t => {
  let delivered = false;
  const fixture = retryFixture(t, { leaseMs: 1200, report: () => {
    if (Date.now() < Date.parse(fixture.options.task.leaseUntil) + 300) throw new TypeError('Engine unavailable');
    delivered = true;
    return Response.json({ accepted: true });
  } });
  await fixture.execute();
  assert.ok(delivered);
  assert.ok(fixture.heartbeats.length >= 2);
  assert.ok(fixture.reports.at(-1).at > Date.parse(fixture.options.task.leaseUntil));
  assertIdenticalReports(fixture, fixture.reports.length);
  assert.equal(fixture.executions(), 1);
});
