import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { globSync } from 'glob';
import { createRuntimeServer } from '../../../../apps/fn-runtime/server.mjs';
import { mintInvocationCredential } from '../../../../apps/control-plane/function-invocation-auth.mjs';
import { invocationFixture } from '../../../../tests/helpers/function-invocation-fixture.mjs';

const base = new URL('./v1/', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, base)));
const index = read('index.json');
const manifest = read('manifest.json');
const validateBody = new Ajv2020({ strict: true, allowUnionTypes: true }).compile(read('legacy-response.schema.json'));
const required = ['object', 'array', 'string', 'number', 'boolean', 'null', 'undefined', 'logs', 'execution-error', 'missing-main', 'unauthorized', 'wrong-target'];
function validateInventory(candidate, digests = manifest) {
  assert.deepEqual(candidate.fixtures.map((f) => f.id).sort(), [...required].sort());
  assert.equal(candidate.serverless64.inventoryVersion, 'v1');
  assert.equal(candidate.serverless64.source, 'https://github.com/gntik-ai/falcone-serverless/issues/64');
  assert.match(candidate.sourceSha, /^[a-f0-9]{40}$/);
  for (const entry of candidate.fixtures) {
    assert.equal(entry.evidenceStatus, 'source-defined-controlled-replay');
    for (const key of ['handlerSource', 'testSource']) assert.ok(readFileSync(new URL('../../../../' + entry[key], import.meta.url)).length);
    assert.ok(digests.files[entry.path]);
  }
  assert.deepEqual(Object.keys(digests.files).sort(), ['index.json', 'legacy-response.schema.json', ...candidate.fixtures.map((f) => f.path)].sort());
  assert.deepEqual(readdirSync(new URL('fixtures/', base)).sort(), candidate.fixtures.map((f) => f.path.split('/')[1]).sort());
  for (const [path, digest] of Object.entries(digests.files)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(path, base))).digest('hex'), digest, path);
  }
}
function expectResponse(actual, expected) {
  assert.deepEqual(actual, expected);
}
test('frozen inventory is complete, attributed, digest checked and discovered', () => {
  validateInventory(index);
  const manifestDigest = createHash('sha256').update(readFileSync(new URL('manifest.json', base))).digest('hex');
  assert.ok(readFileSync(new URL('./README.md', import.meta.url), 'utf8').includes(manifestDigest));
  assert.ok(globSync('docs/contracts/serverless/**/*.contract.test.mjs').includes('docs/contracts/serverless/contract-inventory/inventory.contract.test.mjs'));
  for (const mutate of [
    (v) => v.fixtures.pop(), (v) => delete v.fixtures[0].handlerSource,
    (v) => delete v.fixtures[0].evidenceStatus, (v) => delete v.sourceSha, (v) => delete v.serverless64.inventoryVersion,
  ]) {
    const changed = structuredClone(index); mutate(changed);
    assert.throws(() => validateInventory(changed));
  }
  const changed = structuredClone(manifest); delete changed.files['fixtures/object.json'];
  assert.throws(() => validateInventory(index, changed));
  changed.files['fixtures/object.json'] = '0'.repeat(64);
  assert.throws(() => validateInventory(index, changed));
});
test('controlled runtime listener replays frozen responses offline', async (t) => {
  const previous = process.env.FN_SRC;
  t.after(() => { if (previous === undefined) delete process.env.FN_SRC; else process.env.FN_SRC = previous; });
  t.mock.method(console, 'error', () => {});
  const signing = invocationFixture();
  const target = { audience: 'fixture', tenantId: 'tenant', workspaceId: 'workspace' };
  const caller = { tenantId: 'tenant', workspaceId: 'workspace', principal: 'fixture', actorType: 'tenant_member', roles: [] };
  for (const entry of index.fixtures) {
    const fixture = read(entry.path);
    process.env.FN_SRC = fixture.handler;
    const server = createRuntimeServer({ ...signing.env, K_SERVICE: target.audience, FN_TENANT_ID: target.tenantId, FN_WORKSPACE_ID: target.workspaceId });
    const body = JSON.stringify(fixture.request.body);
    const headers = { ...fixture.request.headers };
    if (fixture.request.authorizationMode !== 'absent') {
      const credentialTarget = fixture.request.authorizationMode === 'wrong-target' ? { ...target, audience: 'other' } : target;
      headers.authorization = `Bearer ${mintInvocationCredential(body, caller, credentialTarget, signing.env)}`;
    }
    const actual = await new Promise((resolve) => {
      const req = Object.assign(new EventEmitter(), { method: fixture.request.method, url: fixture.request.route, headers });
      const res = { writeHead(status, responseHeaders) { this.status = status; this.headers = responseHeaders; }, end(value) { resolve({ status: this.status, headers: this.headers, body: JSON.parse(value) }); } };
      server.emit('request', req, res); req.emit('data', Buffer.from(body)); req.emit('end');
    });
    assert.equal(validateBody(actual.body), true, JSON.stringify(validateBody.errors));
    expectResponse(actual, fixture.response);
    for (const field of Object.keys(actual.body)) {
      for (const replacement of [undefined, 123, []]) {
        const changed = structuredClone(actual);
        if (replacement === undefined) delete changed.body[field]; else changed.body[field] = replacement;
        if (JSON.stringify(changed) !== JSON.stringify(actual)) assert.throws(() => expectResponse(changed, fixture.response));
      }
    }
    const changed = structuredClone(actual); changed.status = 500;
    assert.throws(() => expectResponse(changed, fixture.response));
  }
});

test('schema 1327 incompatibility remains explicit for runtime sync responses', async () => {
  const { default: YAML } = await import('yaml');
  const { schemaValidator } = await import('../../../../tests/contracts/functions-api/support.mjs');
  const document = YAML.parse(readFileSync(new URL('../functions-api/openapi.v1.yaml', import.meta.url), 'utf8'));
  assert.equal(document.info.version, '1.0.0');
  const accepted = schemaValidator(document, 'FunctionInvocationAccepted');
  const error = schemaValidator(document, 'ErrorResponse');
  for (const entry of index.fixtures) {
    const fixture = read(entry.path);
    assert.equal((fixture.response.status === 401 ? error : accepted)(fixture.response.body), false,
      'Runtime envelopes must not be presented as schema 1327 public API evidence');
  }
});


test('legacy schema rejects missing or retyped envelope fields and reuses schema 1327 result types', async () => {
  const { default: YAML } = await import('yaml');
  const document = YAML.parse(readFileSync(new URL('../functions-api/openapi.v1.yaml', import.meta.url), 'utf8'));
  assert.deepEqual(read('legacy-response.schema.json').oneOf[0].properties.result,
    document.components.schemas.FunctionActivationResult.properties.result);
  for (const entry of index.fixtures) {
    const body = read(entry.path).response.body;
    assert.equal(validateBody(body), true);
    for (const field of Object.keys(body)) {
      const changed = structuredClone(body); delete changed[field];
      assert.equal(validateBody(changed), false);
    }
    for (const [field, value] of Object.hasOwn(body, 'logs')
      ? [['status', 123], ['logs', {}]] : [['error', 123]]) {
      assert.equal(validateBody({ ...body, [field]: value }), false);
    }
  }
});
