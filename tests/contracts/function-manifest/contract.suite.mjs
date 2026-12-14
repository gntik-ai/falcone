import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import YAML from 'yaml';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
const json = (relative) => JSON.parse(read(relative));
const contract = '../../../docs/contracts/serverless/';
const schema = json(`${contract}function-manifest/function-manifest.v1.schema.json`);
const grants = json(`${contract}capability-grants/capability-grants.v1.schema.json`);
// The referenced grants contract contains intentionally untyped vendored constraints.
const compile = (useDefaults = false) => new Ajv2020({ allErrors: true, strict: false, useDefaults })
  .addSchema(grants).compile(schema);
const validate = compile();

for (const fixture of json('./positive.json')) {
  test(`manifest accepts ${fixture.name}`, () => {
    assert.equal(validate(fixture.manifest), true, JSON.stringify(validate.errors));
  });
}
for (const fixture of json('./negative.json')) {
  test(`manifest rejects ${fixture.name} at ${fixture.path}`, () => {
    assert.equal(validate(fixture.manifest), false);
    assert.ok(validate.errors.some((error) => {
      const property = error.params.missingProperty ?? error.params.additionalProperty;
      const location = error.instancePath + (property ? `/${property}` : '');
      return location === fixture.path && error.keyword === fixture.keyword;
    }), JSON.stringify(validate.errors));
  });
}

test('minimal manifest applies defaults and preserves the absent base alias', () => {
  const manifest = { schemaVersion: 'v1' };
  const withDefaults = compile(true);
  assert.equal(withDefaults(manifest), true, JSON.stringify(withDefaults.errors));
  assert.deepEqual(manifest, { schemaVersion: 'v1', runtime: { mode: 'wasm' } });
});

test('runtime mode enum and default match every Functions API v1 declaration', () => {
  const api = YAML.parse(read(`${contract}functions-api/openapi.v1.yaml`));
  let count = 0;
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (value.properties?.runtimeMode?.default !== undefined) {
      const mode = value.properties.runtimeMode;
      assert.deepEqual(schema.properties.runtime.properties.mode.enum, mode.enum);
      assert.equal(schema.properties.runtime.properties.mode.default, mode.default);
      count++;
    }
    Object.values(value).forEach(visit);
  };
  visit(api);
  assert.ok(count > 0, 'Functions API runtimeMode declarations must exist');
});

test('README documents the schema version and every default exactly', () => {
  const readme = read(`${contract}function-manifest/README.md`);
  assert.ok(readme.includes(`**${schema.properties.schemaVersion.const}**`));
  const defaults = {};
  const visit = (value, pointer = '') => {
    if (Object.hasOwn(value, 'default')) defaults[pointer] = value.default;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'default' || !child || typeof child !== 'object') continue;
      if (key === 'properties') {
        for (const [name, property] of Object.entries(child)) visit(property, `${pointer}/${name}`);
      } else {
        visit(child, `${pointer}/${key}`);
      }
    }
  };
  visit(schema);
  assert.deepEqual(JSON.parse(readme.match(/```json\n([\s\S]*?)\n```/)[1]), defaults);
});
