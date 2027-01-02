import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { flowRetryRequestSchema, validateFlowRetryRequest } from '../../packages/internal-contracts/src/flow-retry-request.mjs';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';

const document = JSON.parse(readFileSync(new URL('../../apps/control-plane-executor/openapi/control-plane.openapi.json', import.meta.url)));
const retry = document.paths['/v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/retries'].post;
const ajv = new Ajv({ strict: false });

test('public continuation contract uses the same optional request schema as the route', () => {
  assert.equal(retry.requestBody.required, false);
  assert.deepEqual(retry.requestBody.content['application/json'].schema, flowRetryRequestSchema);
  for (const body of [{}, { from: 'failed' }, { from: 'failed', repeatUnknown: false }, { from: 'failed', repeatUnknown: true }]) assert.equal(validateFlowRetryRequest(body), true);
  for (const body of [null, [], { from: 'start' }, { from: 'failed', repeatUnknown: 1 }, { repeatUnknown: false }, { extra: 'value' }]) assert.equal(validateFlowRetryRequest(body), false);
});

for (const [reason, code] of [['run_not_failed', 'RUN_NOT_FAILED'], ['child_run', 'RUN_IS_CHILD'], ['state_unavailable', 'RUN_NOT_RESUMABLE'], ['start_request_unavailable', 'RUN_NOT_RESUMABLE'], ['unsupported_plan', 'RUN_NOT_RESUMABLE'], ['outcome_unknown', 'RUN_OUTCOME_UNKNOWN'], ['invalid_request', 'RUN_CONTINUATION_UNSUPPORTED']]) test(`public ${code} envelope matches its published contract`, async t => {
  const h = await harness(t);
  await h.store.createDefinition({ ...identity, flowId, name: 'Contract flow' });
  const started = await h.request();
  const status = reason === 'invalid_request' ? 400 : 409;
  h.reply(status, { reason, ...(reason === 'outcome_unknown' ? { stepIds: ['pay', 'email'] } : {}) });
  const response = await h.request('POST', `/${encodeURIComponent(started.body.executionId)}/retries`, { from: 'failed' });
  assert.equal(response.status, status);
  assert.equal(response.body.code, code);
  const validate = ajv.compile(retry.responses[status].content['application/json'].schema.oneOf[1]);
  assert.equal(validate(response.body), true, JSON.stringify(validate.errors));
  assert.equal(h.runStore.size, 1);
  assert.ok(h.calls.at(-1).path.includes(runId));
});
