import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { harness, identity, flowId } from '../support/workflow-backend.mjs';

const executionIdFor = (tenantId = identity.tenantId) => `${tenantId}:${identity.workspaceId}:${flowId}:native-${randomUUID()}`;
const notFound = { status: 404, code: 'EXECUTION_NOT_FOUND', message: 'Execution not found' };
const backendUnavailable = { status: 503, code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' };

test('a run recorded nowhere answers 404 for read, cancel and signal when Temporal is not installed', async t => {
  const h = await harness(t, { temporalAvailable: false });
  const call = async (method, executionId, suffix = '', body = {}) => {
    const { status, body: answer } = await h.request(method, `/${encodeURIComponent(executionId)}${suffix}`, body);
    return { status, code: answer.code, message: answer.message };
  };
  const readCancelSignal = async executionId => ({
    read: await call('GET', executionId),
    cancel: await call('POST', executionId, '/cancellations'),
    signal: await call('POST', executionId, '/signals/approve', { approved: true }),
  });

  // Another tenant's run id already reads as not found.
  assert.deepEqual(await call('GET', executionIdFor('tenant-b')), notFound);

  // 503 stays for a run recorded as Temporal while Temporal is not installed.
  const temporalRun = executionIdFor();
  await h.locator.record(identity, temporalRun, { backend: 'temporal', flowId });
  assert.deepEqual(await readCancelSignal(temporalRun), { read: backendUnavailable, cancel: backendUnavailable, signal: backendUnavailable });

  // 503 stays for a recorded native run whose workflow service cannot be reached.
  const nativeRun = executionIdFor();
  const runId = randomUUID();
  await h.locator.record(identity, nativeRun, { backend: 'native', flowId, result: { runId } });
  await h.runStore.set(nativeRun, { ...identity, flowId, version: 1, runId, flowRef: flowId });
  h.reply(500, {});
  assert.deepEqual(await call('GET', nativeRun), backendUnavailable);
  assert.deepEqual(await call('POST', nativeRun, '/cancellations'), backendUnavailable);

  // A run recorded nowhere does not exist.
  assert.deepEqual(await readCancelSignal(executionIdFor()), { read: notFound, cancel: notFound, signal: notFound });
});
