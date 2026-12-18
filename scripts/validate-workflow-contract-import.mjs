import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function validateWorkflowImport(root = new URL('../docs/contracts/workflow/', import.meta.url)) {
  const read = path => readFileSync(new URL(path, root));
  const manifestBytes = read('provenance.json');
  assert.equal(digest(manifestBytes), '5746bc8f0b186bab0bace3162b84cccbab84e9e9d81e669d0f3873e9b1ad209a', 'Import provenance pin changed');
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.version, 'v1-alpha2');
  assert.equal(manifest.mergedCommit, 'c39d35c6a5798e999d44ee5cda4dff96b7a028f5');
  const listed = manifest.files.map(file => file.path).sort();
  function walk(directory, prefix = '') {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = prefix + entry.name;
      return entry.isDirectory() ? walk(join(directory, entry.name), path + '/') : [path];
    });
  }
  assert.deepEqual(walk(fileURLToPath(new URL('upstream/', root))).sort(), listed, 'Unlisted or missing source artifact');
  for (const file of manifest.files) {
    const bytes = read('upstream/' + file.path);
    assert.equal(digest(bytes), file.sha256, file.path);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(blob, file.gitBlob, `Source Git blob mismatch: ${file.path}`);
  }
  const inventoryBytes = read('inventory.json');
  assert.equal(digest(inventoryBytes), '89e3ea8d12868c18b9b2e7677e35a3ea277b191dae50ff9c6b19a9707ecc6e7e', 'Inventory pin changed');
  const inventory = JSON.parse(inventoryBytes);
  assert.equal(inventory.version, manifest.version);
  const nativePath = 'packages/engine-api/contracts/engine-run-v1-alpha2/fixtures.json';
  assert.deepEqual(inventory.nativeCases, JSON.parse(read('upstream/' + nativePath)), 'Missing or unlisted native case');
  for (const { path, ...fixture } of inventory.legacyFixtures) {
    assert.deepEqual(fixture, JSON.parse(read('upstream/' + path)), path);
    assert.equal(fixture.evidence.kind, 'repository');
    assert.equal(fixture.evidence.commit, manifest.legacySourceCommit);
  }
  const inventoried = [...inventory.legacyFixtures.map(f => f.path), ...inventory.alphaFacadeFixtures, ...inventory.supportingEvidence].sort();
  assert.deepEqual(listed.filter(path => path.startsWith('packages/contract-fixtures/fixtures/') && path.endsWith('.json')), inventoried);
  return manifest;
}
