import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateInventory, digest } from '../../../../scripts/validate-contract-inventory.mjs';

const base = new URL('../../../serverless/', import.meta.url);
const read = (name) => readFileSync(new URL(name, base));
const json = (name) => JSON.parse(read(name));
const inventory = json('contract-inventory.json');

test('published inventory passes schema, pinned source provenance, digests and consumer preflight', () => {
  assert.deepEqual(validateInventory(inventory), json('contract-inventory.preflight.json'));
  for (const [file, hash] of Object.entries(json('contract-inventory.manifest.json').files)) {
    assert.equal(digest(read(file)), hash, file);
  }
  assert.equal(validateInventory(inventory).coverage.observed, 0);
});

const malformed = {
  'missing provenance': v => { delete v.contracts[0].claims.endpoint.provenance; },
  'missing source SHA': v => { delete v.contracts[0].claims.endpoint.provenance.source_sha; },
  'missing source location': v => { delete v.contracts[0].claims.endpoint.provenance.source_location; },
  'missing digest': v => { delete v.contracts[0].claims.endpoint.provenance.digest; },
  'wrong digest': v => { v.contracts[0].claims.endpoint.provenance.digest = `sha256:${'0'.repeat(64)}`; },
  'unknown status': v => { v.contracts[0].status = 'deployed'; },
  'duplicate ID': v => { v.contracts.push(structuredClone(v.contracts[0])); },
  'invented observed state': v => {
    v.contracts[0].status = 'observed';
    for (const claim of Object.values(v.contracts[0].claims)) claim.status = 'observed';
    v.contracts[0].claims.status.value = 'observed';
  },
  'missing required field': v => { delete v.contracts[0].authentication; },
  'invented endpoint': v => { v.contracts[0].endpoint = '/invented'; },
  'missing websocket semantic': v => { delete v.websocket.draining; },
  'missing websocket field': v => { delete v.websocket.reconnect.bound; },
  'invented websocket observation': v => { v.websocket.ordering.scope = { status: 'observed', value: 'global' }; },
  'invented function enumeration': v => { v.functions.push({ function_id: 'invented' }); },
  'changed upstream pin': v => { v.upstream.inventoryVersion = 'latest'; }
};
for (const [name, mutate] of Object.entries(malformed)) {
  test(`published inventory rejects ${name}`, () => {
    const fixture = structuredClone(inventory);
    mutate(fixture);
    assert.throws(() => validateInventory(fixture));
  });
}
