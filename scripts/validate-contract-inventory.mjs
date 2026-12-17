import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root));
const json = (path) => JSON.parse(read(path));
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const inventoryPath = 'docs/serverless/contract-inventory.json';
const directory = 'docs/serverless/';
const validateSchema = new Ajv2020({ strict: true }).compile(json(`${directory}contract-inventory.schema.json`));
export const requiredSemantics = {
  url: ['paths', 'unknown_path_response'],
  authentication: ['rejection_phase', 'status_or_close_code', 'frames_before_rejection'],
  ordering: ['scope', 'duplicate_policy', 'individual_delivery'],
  backpressure: ['mechanism', 'bound'],
  reconnect: ['credential_requirement', 'bound', 'replay_policy'],
  draining: ['new_handshake_response', 'close_behavior', 'bound']
};

export function validateInventory(inventory = json(inventoryPath)) {
  assert.ok(validateSchema(inventory), JSON.stringify(validateSchema.errors));
  const publication = json(`${directory}contract-inventory.manifest.json`);
  assert.equal(publication.version, inventory.version);
  assert.equal(publication.algorithm, 'sha256');
  assert.deepEqual(Object.keys(publication.files).sort(), [
    'contract-inventory.json', 'contract-inventory.schema.json',
    'contract-inventory.provenance.json', 'contract-inventory.preflight.json'
  ].sort());
  for (const [path, hash] of Object.entries(publication.files)) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(digest(read(directory + path)), hash, `Publication digest mismatch: ${path}`);
  }
  const ledger = json(`${directory}contract-inventory.provenance.json`);
  const ids = new Set();
  const verifyClaim = (claim) => {
    const p = claim.provenance;
    assert.ok(!p.source_path.startsWith('/') && !p.source_path.split('/').includes('..'), 'Unsafe source path');
    assert.equal(`sha256:${digest(read(p.source_path))}`, p.digest, 'Working source drift');
  };
  for (const contract of inventory.contracts) {
    assert.ok(!ids.has(contract.contract_id), 'Duplicate contract ID');
    ids.add(contract.contract_id);
    assert.deepEqual(contract.claims, ledger.claims[contract.contract_id], 'Frozen evidence changed');
    for (const field of ['protocol', 'status', 'endpoint', 'transport', 'authentication', 'behaviors']) {
      assert.deepEqual(contract[field], contract.claims[field]?.value, `Missing or inconsistent claim: ${field}`);
      assert.equal(contract.claims[field].status, contract.status, 'Evidence status mismatch');
      verifyClaim(contract.claims[field]);
    }
  }
  assert.deepEqual([...ids].sort(), Object.keys(ledger.claims).sort(), 'Missing contract');
  assert.deepEqual(inventory.functions_envelopes, ledger.functions_envelopes);
  verifyClaim(inventory.functions_envelopes);
  const manifestPath = inventory.functions_envelopes.value.manifest;
  const manifest = json(manifestPath);
  const base = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1);
  for (const [path, hash] of Object.entries(manifest.files)) assert.equal(digest(read(base + path)), hash);
  assert.deepEqual(inventory.upstream, json(base + 'index.json').serverless64);
  const blockers = [];
  assert.deepEqual(Object.keys(inventory.websocket).sort(), Object.keys(requiredSemantics).sort());
  for (const [semantic, fields] of Object.entries(requiredSemantics)) {
    assert.deepEqual(Object.keys(inventory.websocket[semantic]).sort(), [...fields].sort());
    for (const field of fields) {
      const claim = inventory.websocket[semantic][field];
      // Version 1 intentionally freezes these gaps rather than inventing wire semantics.
      assert.equal(claim.status, 'unresolved');
      assert.equal(claim.value, null);
      assert.ok(typeof claim.blocker === 'string' && claim.blocker.length > 0);
      blockers.push(`websocket.${semantic}.${field}: ${claim.blocker}`);
    }
  }
  return {
    inventory_sha256: digest(read(inventoryPath)),
    coverage: { observed: inventory.contracts.filter(c => c.status === 'observed').length, source_defined: inventory.contracts.filter(c => c.status === 'source-defined').length, proposed: inventory.contracts.filter(c => c.status === 'proposed').length, unresolved_websocket_fields: blockers.length },
    consumers: {
      '#1326': { can_resume: true, scope: 'Inventory prerequisite satisfied; deployed MCP filter yields none-found.' },
      '#1328': { can_resume: false, blockers: [inventory.function_inventory_blocker] },
      '#1338': { can_resume: false, blockers },
      '#1366': { can_resume: false, blockers: [inventory.function_inventory_blocker, 'Qualification and OCI predecessor evidence remain external prerequisites.'] }
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(validateInventory(), null, 2));
