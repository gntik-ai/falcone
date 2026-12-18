import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { nativeFixture } from '../support/native-dispatch-fixture.mjs';
import { createNativeAttemptContext } from '../../apps/control-plane/serverless/credentials/native-attempt.mjs';

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const ajv = new Ajv2020({ strict: false });
ajv.addSchema(load('../../docs/contracts/serverless/capability-grants/capability-grants.v1.schema.json'));
const validate = ajv.compile(load('../../docs/contracts/serverless/execution-credential/execution-credential.v1.claims.schema.json'));
const fixtures = load('../../docs/contracts/serverless/execution-credential/fixtures/v1-valid.json');

test('native alpha empty-grant claims validate against the unchanged credential contract and fixture claim shape', async () => {
  const { snapshot, context } = nativeFixture();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const result = await createNativeAttemptContext({ snapshot, ...context,
    scope: { tenantId: snapshot.revision.tenant_id, workspaceId: snapshot.revision.workspace_id,
      resourceId: snapshot.revision.function_id }, pool_profile: context.credential.pool_profile }, {
    env: { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true' },
    audience: 'fixture-worker', maxLifetimeSeconds: 30, clock: () => 1800000000,
    keySource: { getSigningKey: () => ({ kid: 'test', key: privateKey }) }, keySet: new Map([['test', publicKey]]),
  });
  assert.equal(result.verdict, 'accept');
  const claims = result.context.credential;
  assert.equal(validate(claims), true);
  for (const fixture of fixtures) {
    assert.equal(validate(fixture.claims), true);
    assert.deepEqual(Object.keys(claims).sort(), Object.keys(fixture.claims).sort());
  }
  assert.deepEqual(claims.allowed_capabilities, []);
});
