import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { createIssuer, verify } from '../../../serverless/credentials/index.mjs';

const load = (path) => JSON.parse(readFileSync(new URL(`../../../../../docs/contracts/${path}`, import.meta.url)));
const ajv = new Ajv2020({ strict: false });
ajv.addSchema(load('serverless/capability-grants/capability-grants.v1.schema.json'));
const validate = ajv.compile(load('serverless/execution-credential/execution-credential.v1.claims.schema.json'));

test('issued credentials conform to every execution credential accepting fixture', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  for (const fixture of load('serverless/execution-credential/fixtures/v1-valid.json')) {
    const scope = fixture.context;
    const issue = createIssuer({
      authenticateCaller: async () => ({ subject: 'verified-dispatcher' }),
      authorize: async () => scope, reserveContext: async () => scope,
      keySource: { getSigningKey: async () => ({ kid: 'test', key: privateKey }) },
      maxLifetimeSeconds: scope.max_lifetime_seconds, clock: () => fixture.claims.iat,
    });
    const issued = await issue({ serviceIdentity: {}, authorization: {}, quotaReservation: {},
      lifetimeSeconds: fixture.claims.exp - fixture.claims.iat });
    assert.equal(issued.verdict, 'accept', fixture.name);
    const verified = verify(issued.credential, scope, new Map([['test', publicKey]]));
    assert.equal(verified.verdict, 'accept', fixture.name);
    assert.equal(validate(verified.claims), true, fixture.name);
    assert.deepEqual(verified.claims, fixture.claims, fixture.name);
  }
});
