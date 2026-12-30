import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeFlowRun, parseFunctionRequest } from '../flow-run-authority.mjs';

test('a signed child run is admitted with only control-plane invocation settings and no engine resolver', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'flow-child-authority-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyFile = join(directory, 'public.pem');
  writeFileSync(publicKeyFile, publicKey.export({ type: 'spki', format: 'pem' }));
  const env = {
    FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
    FLOW_FUNCTIONS_ISSUER: 'worker',
    FLOW_FUNCTIONS_AUDIENCE: 'control-plane',
    FLOW_FUNCTIONS_CALLER: 'flow-worker',
    FLOW_FUNCTIONS_KEY_ID: 'test-key',
    FLOW_FUNCTIONS_PUBLIC_KEY_FILE: publicKeyFile,
  };
  const rawBody = Buffer.from(JSON.stringify({
    operationId: 'storage-step', attemptId: 'attempt-1', actionId: 'function-1', params: {},
  }));
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const pool = {
    async query(sql, values) {
      // The root has a live execution credential; the child has no local routing row.
      if (sql.includes('FROM flow_native_runs') && values[0] === 'root') {
        return { rows: [{ flow_id: 'root-flow' }] };
      }
      return { rows: [] };
    },
  };
  async function admit(taskRunId) {
    const claims = {
      iss: env.FLOW_FUNCTIONS_ISSUER, aud: env.FLOW_FUNCTIONS_AUDIENCE,
      sub: env.FLOW_FUNCTIONS_CALLER, tenantId: 'tenant', workspaceId: 'workspace',
      runId: 'root', ...(taskRunId ? { taskRunId } : {}),
      iat: now, nbf: now, exp: now + 60, jti: 'assertion-1',
      bodySha256: createHash('sha256').update(rawBody).digest('hex'),
    };
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: env.FLOW_FUNCTIONS_KEY_ID })}.${encode(claims)}`;
    const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString('base64url')}`;
    return authorizeFlowRun({
      env, pool, rawBody, params: { runId: 'root' }, clock: () => new Date(now * 1000),
      req: { headers: { authorization: `Bearer ${assertion}` } },
    }, parseFunctionRequest);
  }

  const root = await admit();
  assert.equal(root.actualRunId, 'root', `The active root must be admitted: ${JSON.stringify(root)}`);
  const child = await admit('child');
  assert.equal(child.statusCode, undefined,
    `A signed child of an active root must be admitted without engine settings; received ${JSON.stringify(child)}`);
  assert.equal(child.actualRunId, 'child');
  assert.equal(child.rootFlowId, 'root-flow');
});
