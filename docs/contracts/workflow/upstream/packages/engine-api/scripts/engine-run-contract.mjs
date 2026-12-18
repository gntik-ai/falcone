import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
const root = new URL('../../../', import.meta.url);
const base = 'packages/engine-api/contracts/engine-run-v1/';
const bytes = path => readFileSync(new URL(path, root));
const read = path => JSON.parse(bytes(path));
const hash = data => createHash('sha256').update(data).digest('hex');
const manifest = read(base + 'manifest.json');
assert.equal(hash(bytes(base + 'manifest.json')), '30171e42b45f39ffc8d358bdc1debaacd27cdc5716bb54637caf389f6ee4e0d4');
function pins(m) {
  assert.equal(m.contract, 'ctr-engine-run-api');
  assert.equal(m.version, 'v1');
  assert.equal(m.sourceCommit, '670d44ab9f591e2235652f951c43e601caa92170');
  assert.equal(Object.keys(m.files).length, 8);
  // The manifest records historical implementation evidence, not a freeze on runtime fixes.
  // Preserve those exact source bytes offline; contract/schema/fixture paths stay live.
  for (const [path, digest] of Object.entries(m.files)) {
    const evidence = path === 'packages/engine/src/runs/index.ts'
      ? 'packages/engine-api/test/fixtures/engine-run-v1/runs-index.ts.txt' : path;
    assert.equal(hash(bytes(evidence)), digest, path);
  }
}
pins(manifest);
const changed = structuredClone(manifest);
changed.files[base + 'fixtures.json'] = '0'.repeat(64);
assert.throws(() => pins(changed));
const changedSource = structuredClone(manifest);
changedSource.files['packages/engine/src/runs/index.ts'] = '0'.repeat(64);
assert.throws(() => pins(changedSource));
const schema = read(base + 'schema.json');
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(schema);
const validate = (name, value) => ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);
// Compile every definition, including definitions not exercised by positive cases.
for (const name of Object.keys(schema.definitions)) ajv.compile({ $ref: `${schema.$id}#/definitions/${name}` });
const broken = structuredClone(schema);
broken.definitions.StartRunRequest.properties.flowRef = { $ref: '#/definitions/Missing' };
assert.throws(() => new Ajv({ strict: false, validateFormats: false }).compile({ ...broken, $ref: '#/definitions/StartRunRequest' }));
const expected = ['start','replay','conflict','unknown-plan','wrong-version','unavailable','get-none','get-succeeded','get-failed','get-cancelled','get-terminated','not-found'];
function fixtures(cases) {
  assert.deepEqual(cases.map(c => c.id), expected);
  for (const c of cases) {
    assert.equal(c.contractVersion, 'v1');
    assert.ok(validate(c.responseSchema, c.response), JSON.stringify(ajv.errors));
    if (c.method === 'POST') {
      assert.equal(c.path, '/runs');
      assert.ok(validate('StartRunRequest', c.request));
    } else assert.equal(c.path, '/runs/' + cases[0].response.runId);
  }
  assert.deepEqual(cases[0].response, cases[1].response);
  assert.deepEqual(cases.map(c => c.status), [201,200,409,422,422,503,200,200,200,200,200,404]);
}
const cases = read(base + 'fixtures.json');
fixtures(cases);
assert.throws(() => fixtures(cases.slice(1)));
const wrong = structuredClone(cases); wrong[0].contractVersion = 'v2';
assert.throws(() => fixtures(wrong));
for (const field of ['flowRef','definitionVersion','compiledPlanHash','idempotencyKey']) {
  const request = structuredClone(cases[0].request); delete request[field];
  assert.equal(validate('StartRunRequest', request), false);
}
for (const mutation of [{ tenantId: 'untrusted' }, { actor: 'untrusted' }, { workspaceId: 'untrusted' }, { compiledPlanHash: 'invalid' }, { definitionVersion: 7 }, { flowRef: '' }]) {
  assert.equal(validate('StartRunRequest', { ...cases[0].request, ...mutation }), false);
}
console.log('ctr-engine-run-api v1: pins, offline refs, fixtures and negative checks passed');
for (const outcome of ['succeeded', 'failed']) {
  const view = structuredClone(cases.find(c => c.id === `get-${outcome}`).response);
  delete view[outcome === 'succeeded' ? 'output' : 'error'];
  assert.equal(validate('RunView', view), false);
}
assert.equal(validate('RunView', { ...cases[6].response, executionStatus: 'terminal' }), false);
const legacyStart = read('packages/contract-fixtures/fixtures/runs/start.json');
const legacyGet = read('packages/contract-fixtures/fixtures/runs/get.json');
assert.equal(legacyStart.evidence.commit, '47674add95223e6ccd7f6f0dcd11106469a0a30e');
assert.deepEqual(legacyStart.fixture.responseSchema.required, ['executionId','workflowId','runId','version','status']);
assert.equal(legacyStart.fixture.responseSchema.fields.find(f => f.name === 'version').type, 'number');
assert.equal(legacyGet.fixture.responseSchema.fields.find(f => f.name === 'version').type, 'string|null');
for (const name of ['input','result']) assert.equal(legacyGet.fixture.responseSchema.fields.find(f => f.name === name).type, 'null');

// Additional immutable alpha pin; predecessor checks above remain unchanged.
await import('./engine-run-alpha2-contract.mjs');
