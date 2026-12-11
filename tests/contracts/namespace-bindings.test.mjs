import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { createNamespaceResolver } from '../../apps/control-plane/namespace-resolver.mjs';

const root = new URL('../../docs/contracts/serverless/namespace-bindings/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('fixtures/v1/cases.json', root)));
const schema = JSON.parse(readFileSync(new URL('namespace-bindings.v1.schema.json', root)));
const validate = new Ajv2020().compile(schema);

test('v1 conformance fixtures validate shape and placement semantics', () => {
  assert.ok(validate(fixture.bindings));
  const resolver = createNamespaceResolver(fixture.bindings);
  for (const entry of fixture.cases) {
    if (entry.expected) assert.equal(resolver.resolve(entry.identity, entry.revision), entry.expected, entry.name);
    else assert.throws(() => resolver.resolve(entry.identity, entry.revision), { code: 'NAMESPACE_BINDING_UNAVAILABLE' });
  }
  assert.ok(validate(fixture.collision));
  assert.throws(() => createNamespaceResolver(fixture.collision), /multiple tenants/);
  for (const invalid of [{ ...fixture.bindings, schema_version: 2 }, { ...fixture.bindings, namespace: 'default' }]) {
    assert.equal(validate(invalid), false);
    assert.throws(() => createNamespaceResolver(invalid), /Invalid/);
  }
});
