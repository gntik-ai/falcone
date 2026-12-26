import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LANGUAGE_OWNER_COMMIT, languageProvenance, languageMatrix, FUNCTION_LANGUAGES } from '../../apps/control-plane/function-builds/languages.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('revision 9 owner matrix is byte-identical and pinned to the later shared-builder revision 9 merge commit', () => {
  assert.equal(LANGUAGE_OWNER_COMMIT, '38f9e23dbe122442e2279749c6675d2eab460ad2');
  assert.equal(languageMatrix.matrixVersion, '9');
  assert.equal(createHash('sha256').update(readFileSync('docs/contracts/language-profile-provenance.json')).digest('hex'),
    'd5c288d94da3fb50c847e1f2e6d7505a0dce402c7e964fdf03139124639a1708');
  assert.equal(languageProvenance.files.length, 3);
  for (const file of languageProvenance.files) {
    const bytes = readFileSync(file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), file.gitBlob);
    if (process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT) assert.deepEqual(bytes,
      execFileSync('git', ['-C', process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT, 'show', `${LANGUAGE_OWNER_COMMIT}:${file.path}`]));
  }
  assert.deepEqual(languageMatrix.profiles.python, readPythonOwnerImport().matrix.profiles.python);
  assert.deepEqual(FUNCTION_LANGUAGES.map(item => item.sourceFile), ['source.py', 'source.js', 'source.ts', 'source.go']);
});

test('the flat control-plane image ships every matrix file required at startup', () => {
  const dockerfile = readFileSync('apps/control-plane/Dockerfile', 'utf8').replace(/\\\n/g, ' ');
  const copies = [...dockerfile.matchAll(/^COPY\s+(.+)$/gm)].map(match => match[1].trim().split(/\s+/));
  for (const path of ['docs/contracts/language-profile-provenance.json', ...languageProvenance.files.map(file => file.path)]) {
    assert.ok(copies.some(parts => parts.at(-1) === '/docs/contracts/' && parts.slice(0, -1).includes(path)), `${path} must be readable from /app/function-builds/languages.mjs`);
  }
});
