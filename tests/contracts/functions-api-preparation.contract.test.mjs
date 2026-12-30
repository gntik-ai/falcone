// #2388: revision 1.7.0 and the published public contract describe a version being prepared.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const version = n => YAML.parse(read(`docs/contracts/serverless/functions-api/openapi.v1.${n}.yaml`));
const documents = () => [version(7),
  JSON.parse(read('apps/control-plane-executor/openapi/families/functions.openapi.json')),
  JSON.parse(read('apps/control-plane-executor/openapi/control-plane.openapi.json'))];

test('the action and build schemas declare the preparation fields', () => {
  for (const document of documents()) {
    const { FunctionAction: action, FunctionBuildSummary: build } = document.components.schemas;
    for (const field of ['activeVersionNumber', 'preparingVersionNumber']) assert.deepEqual(action.properties[field].type, ['integer', 'null']);
    assert.deepEqual(build.properties.versionNumber.type, ['integer', 'null']);
    assert.ok(build.properties.status.enum.includes('preparing'));
  }
});

test('revision 1.7.0 only adds to revision 1.6.0', () => {
  const next = version(7);
  assert.equal(next.info.version, '1.7.0');
  const { FunctionAction: action, FunctionBuildSummary: build } = next.components.schemas;
  delete action.properties.activeVersionNumber;
  delete action.properties.preparingVersionNumber;
  delete build.properties.versionNumber;
  delete build.properties.status.description;
  build.properties.status.enum = build.properties.status.enum.filter(value => value !== 'preparing');
  next.info.version = '1.6.0';
  assert.deepEqual(next, version(6));
});
