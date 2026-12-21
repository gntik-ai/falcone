import test from 'node:test';
import assert from 'node:assert/strict';
import { request, setting, segment } from './client.mjs';
import { readOwnerWorkloads } from '../support/python-alpha-staging.mjs';

test('staging function returns the owner result and appears in public activation history', async () => {
  try {
    const functionId = setting('ALPHA_PROOF_FUNCTION_IDS').split(',')[0];
    const path = `/v1/functions/actions/${segment(functionId)}`;
    const [workload] = await readOwnerWorkloads();
    const receipt = await request(`${path}/invocations`, 'POST', workload.input);
    assert.equal(receipt.status, 'completed');
    assert.ok(receipt.invocationId);
    const result = await request(`${path}/activations/${segment(receipt.invocationId)}/result`);
    assert.deepEqual(result.result, workload.expected);
    const history = await request(`${path}/activations`);
    assert.ok(history.items.some(item => item.activationId === receipt.invocationId));
  } catch { throw new Error('STAGING_FUNCTION_SMOKE_FAILED'); }
});
