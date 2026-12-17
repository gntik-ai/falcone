import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../../docs/contracts/serverless/revision-record/', import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const validate = new Ajv2020({ allErrors: true, strict: true }).compile(read('revision-record.v1.schema.json'));

for (const mode of ['wasm', 'oci']) {
  test(`revision record v1 accepts the ${mode} fixture`, () => {
    assert.equal(validate(read(`fixtures/${mode}.json`)), true, JSON.stringify(validate.errors));
  });
}

for (const [name, keyword, params] of [
  ['missing-revision-id', 'required', { missingProperty: 'revision_id' }],
  ['missing-runtime-mode', 'required', { missingProperty: 'runtime_mode' }],
  ['unknown-runtime-mode', 'enum', { allowedValues: ['wasm', 'oci'] }]
]) {
  test(`revision record v1 rejects the ${name} fixture`, () => {
    assert.equal(validate(read(`fixtures/malformed/${name}.json`)), false);
    assert.equal(validate.errors.length, 1);
    assert.equal(validate.errors[0].keyword, keyword);
    assert.deepEqual(validate.errors[0].params, params);
  });
}

for (const field of ['revision_id', 'function_id', 'tenant_id', 'workspace_id']) {
  test(`revision record v1 requires a nonempty ${field}`, () => {
    for (const value of [undefined, '', null, 42]) {
      const record = read('fixtures/wasm.json');
      if (value === undefined) delete record[field];
      else record[field] = value;
      assert.equal(validate(record), false);
    }
  });
}

test('revision record v1 rejects additional fields', () => {
  assert.equal(validate({ ...read('fixtures/wasm.json'), schema_version: 'v1' }), false);
  assert.equal(validate.errors[0].keyword, 'additionalProperties');
});
