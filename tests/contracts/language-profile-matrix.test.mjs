import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LANGUAGE_OWNER_COMMIT, languageProvenance, languageMatrix, FUNCTION_LANGUAGES } from '../../apps/control-plane/function-builds/languages.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('revision 11 owner matrix is byte-identical and pinned to the later shared-builder revision 11 merge commit', () => {
  assert.equal(LANGUAGE_OWNER_COMMIT, '68fdc50d019811108b9bddab2d44857a94f342b6');
  assert.equal(languageMatrix.matrixVersion, '11');
  assert.equal(createHash('sha256').update(readFileSync('docs/contracts/language-profile-provenance.json')).digest('hex'),
    '46cf52ff037b0adb7e32a9603e9293cf7fde9098dd2337bdb55361df81355fa7');
  assert.equal(languageProvenance.files.length, 3);
  for (const file of languageProvenance.files) {
    const bytes = readFileSync(file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), file.gitBlob);
    if (process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT) assert.deepEqual(bytes,
      execFileSync('git', ['-C', process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT, 'show', `${LANGUAGE_OWNER_COMMIT}:${file.path}`]));
  }
  assert.deepEqual(languageMatrix.profiles.python, readPythonOwnerImport().matrix.profiles.python);
  assert.deepEqual(FUNCTION_LANGUAGES.map(item => item.sourceFile), ['source.py', 'source.js', 'source.ts', 'source.go', 'Function.java', 'Function.cs']);
});

test('the flat control-plane image ships every matrix file required at startup', () => {
  const dockerfile = readFileSync('apps/control-plane/Dockerfile', 'utf8').replace(/\\\n/g, ' ');
  const copies = [...dockerfile.matchAll(/^COPY\s+(.+)$/gm)].map(match => match[1].trim().split(/\s+/));
  for (const path of ['docs/contracts/language-profile-provenance.json', ...languageProvenance.files.map(file => file.path)]) {
    assert.ok(copies.some(parts => parts.at(-1) === '/docs/contracts/' && parts.slice(0, -1).includes(path)), `${path} must be readable from /app/function-builds/languages.mjs`);
  }
});
