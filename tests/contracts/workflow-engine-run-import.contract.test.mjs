import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { validateWorkflowImport } from '../../scripts/validate-workflow-contract-import.mjs';

const source = new URL('../../docs/contracts/workflow/', import.meta.url);

test('workflow import preserves exact owner bytes, source pins and exhaustive inventory', () => {
  validateWorkflowImport();
});

test('owner start/status/unavailable schemas, offline references and identity examples validate', () => {
  const result = spawnSync(process.execPath, [new URL('upstream/packages/engine-api/scripts/engine-run-contract.mjs', source).pathname], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /v1-alpha2: immutable pins/);
});

test('workflow import rejects changed bytes, unknown versions, dropped cases and missing references', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'workflow-import-'));
  const root = pathToFileURL(temporary + '/');
  const mutateJson = (path, mutation) => {
    const file = join(temporary, path);
    const value = JSON.parse(readFileSync(file));
    mutation(value);
    writeFileSync(file, JSON.stringify(value));
  };
  const base = 'upstream/packages/engine-api/contracts/engine-run-v1-alpha2/';
  const mutations = [
    () => mutateJson('provenance.json', m => { m.version = 'v999'; }),
    () => mutateJson('provenance.json', m => { m.files[0].sha256 = '0'.repeat(64); }),
    () => mutateJson('inventory.json', m => { m.nativeCases.pop(); }),
    () => mutateJson(base + 'fixtures.json', m => { m.pop(); }),
    () => mutateJson(base + 'schema.json', m => { m.definitions.RunView = { $ref: './missing.json' }; }),
    () => unlinkSync(join(temporary, base + 'identity.json')),
    () => writeFileSync(join(temporary, base + 'unlisted.json'), '{}')
  ];
  try {
    for (const mutation of mutations) {
      cpSync(source, temporary, { recursive: true });
      validateWorkflowImport(root);
      mutation();
      assert.throws(() => validateWorkflowImport(root));
      rmSync(temporary, { recursive: true });
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
