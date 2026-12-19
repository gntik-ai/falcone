import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const importer = resolve('scripts/import-python-wasm.mjs');
test('offline importer preserves owner bytes and permits only matrix-referenced evidence', () => {
  const root = mkdtempSync('.python-import-test-');
  const owner = resolve(root, 'owner');
  const consumer = resolve(root, 'consumer');
  try {
    mkdirSync(owner);
    mkdirSync(consumer);
    cpSync('docs/contracts/python-wasm/upstream/docs', `${owner}/docs`, { recursive: true });
    const path = 'docs/contracts/compatibility.json';
    const matrixPath = `${owner}/docs/contracts/language-profile-matrix.json`;
    const matrix = JSON.parse(readFileSync(matrixPath));
    // Synthetic reference exercises import mechanics only, never alpha eligibility.
    matrix.profiles.python.evidence.compatibility = { artifactId: path };
    writeFileSync(matrixPath, JSON.stringify(matrix));
    writeFileSync(`${owner}/${path}`, '{"fixtureOnly":true}\n');
    execFileSync('git', ['init', '-q', owner]);
    execFileSync('git', ['-C', owner, 'add', 'docs']);
    execFileSync('git', ['-C', owner, '-c', 'user.name=Import Test', '-c', 'user.email=import-test@example.invalid', 'commit', '-qm', 'Synthetic owner import test']);
    const commit = execFileSync('git', ['-C', owner, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const run = extras => spawnSync(process.execPath, [importer, owner, commit, ...extras], { cwd: consumer, encoding: 'utf8' });
    const rejected = run(['docs/contracts/unlisted.json']);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /not referenced/);
    assert.equal(existsSync(`${consumer}/docs/contracts/python-wasm/provenance.json`), false);
    const accepted = run([path]);
    assert.equal(accepted.status, 0, accepted.stderr);
    const provenance = JSON.parse(readFileSync(`${consumer}/docs/contracts/python-wasm/provenance.json`));
    assert.equal(provenance.commit, commit);
    assert.equal(provenance.files.length, 5);
    for (const file of provenance.files) {
      const bytes = readFileSync(`${consumer}/docs/contracts/python-wasm/upstream/${file.path}`);
      assert.deepEqual(bytes, readFileSync(`${owner}/${file.path}`));
      assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.equal(file.gitBlob, execFileSync('git', ['-C', owner, 'rev-parse', `${commit}:${file.path}`], { encoding: 'utf8' }).trim());
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
