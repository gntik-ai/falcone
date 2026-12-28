// Issue #2374: without a mail server the native worker never claims email.send, so the step stays
// 'Scheduled' and the run 'Running' without end instead of failing with CAPABILITY_UNAVAILABLE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';
import { createAssertionSigner, createNativeWorker } from '../../apps/workflow-worker/src/native-worker-runtime.mjs';

process.env.FLOW_EXECUTION_TOKEN_SECRET ??= randomBytes(32).toString('hex');

const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
// No smtp: the installation has no mail server.
const config = { issuer: 'worker', audience: 'engine', caller: 'hosted', keyId: 'kid', actorSubject: 'worker',
  concurrency: 8, workspaceConcurrency: 2, graceMs: 100, requestTimeoutMs: 2000, excludeFunctions: [] };
const assertion = createAssertionSigner(config, generateKeyPairSync('ed25519').privateKey);
const store = { owns: async () => true, credential: async () => mintExecutionToken(scope.tenantId, scope.workspaceId),
  scopes: async () => [scope] };
const input = { to: ['alice@rcpt.example'], subject: 'Quarterly secret subject', body: 'very private body' };

test('without a mail server a scheduled email.send step is claimed and fails once with CAPABILITY_UNAVAILABLE', async t => {
  const claimedTypes = [], reports = [], logs = [];
  let pending = true;
  // Like the real engine, hand out the scheduled step only to a claim that names its type.
  const engine = async (s, op, body) => {
    if (op === 'claim') {
      claimedTypes.push(body.taskTypes);
      if (!pending || !body.taskTypes.includes('email.send')) return null;
      pending = false;
      return { ...scope, type: 'email.send', runId: 'run-a', rootRunId: 'run-a', operationId: 'op', attemptId: 'attempt',
        fencingToken: '1', expectedRevision: '0', leaseUntil: new Date(Date.now() + 10000).toISOString(), input, ambiguous: false };
    }
    if (op === 'complete' || op === 'fail') reports.push({ op, body });
    return { accepted: true };
  };
  const worker = createNativeWorker({ config, store, engine, assertion, log: line => logs.push(line) });
  t.after(async () => { worker.stop(); await worker.done; });

  const deadline = Date.now() + 3000;
  while (!reports.length && Date.now() < deadline) await delay(5);

  assert.ok(reports.length, `the email.send step stayed scheduled: no worker claimed it (claimed types: ${claimedTypes[0]?.join(', ')})`);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].op, 'fail');
  assert.equal(reports[0].body.error.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(reports[0].body.error.retryable, false);
  for (const value of [input.to[0], input.subject, input.body]) {
    assert.ok(!`${logs.join('\n')}${JSON.stringify(reports)}`.includes(value));
  }
});
