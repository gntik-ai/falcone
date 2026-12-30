import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
test('Internet access is documented in revision 1.8 and both published API surfaces', () => {
  const next = YAML.parse(read('docs/contracts/serverless/functions-api/openapi.v1.8.yaml'));
  for (const doc of [next, ...['families/functions.openapi.json', 'control-plane.openapi.json'].map(path => JSON.parse(read(`apps/control-plane-executor/openapi/${path}`)))]) {
    for (const name of ['FunctionExecutionConfiguration', 'FunctionActionExecutionConfiguration']) {
      const hosts = doc.components.schemas[name].properties.allowedHosts;
      assert.equal(hosts.maxItems, 10);
      assert.equal(hosts.uniqueItems, true);
      assert.equal(hosts.items.type, 'string');
    }
  }
  for (const name of ['FunctionExecutionConfiguration', 'FunctionActionExecutionConfiguration']) delete next.components.schemas[name].properties.allowedHosts;
  next.info.version = '1.7.0';
  assert.deepEqual(next, YAML.parse(read('docs/contracts/serverless/functions-api/openapi.v1.7.yaml')));
});
