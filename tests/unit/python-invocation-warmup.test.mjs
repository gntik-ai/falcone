import test from 'node:test';
import assert from 'node:assert/strict';
import { warmNativeInvocation } from '../../scripts/lib/python-invocation-warmup.mjs';

test('completed invocation failures are returned after one attempt', async () => {
  let calls = 0;
  const failure = { ok: false, activationId: 'failed-activation' };
  const result = await warmNativeInvocation(async () => { calls++; return failure; });
  assert.equal(calls, 1);
  assert.equal(result.value, failure);
  assert.equal(result.warmup.attempts, 1);
});

test('native warm-up stops after three failures and retains attempts and duration', async () => {
  let calls = 0;
  await assert.rejects(warmNativeInvocation(async () => { calls++; throw new Error('COLD'); }), error => {
    assert.equal(error.message, 'NATIVE_WARMUP_EXHAUSTED');
    assert.equal(error.warmup.attempts, 3);
    assert.ok(error.warmup.durationMs >= 0);
    return true;
  });
  assert.equal(calls, 3);
});
test('native warm-up enforces the elapsed ceiling even for a hung invocation', async () => {
  await assert.rejects(warmNativeInvocation(() => new Promise(() => {}), { ceilingMs: 10 }), error => {
    assert.equal(error.message, 'NATIVE_WARMUP_EXHAUSTED');
    assert.ok(error.warmup.attempts <= 3);
    return true;
  });
});
