import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LANGUAGE_OWNER_COMMIT, languageProvenance, languageMatrix, previousLanguageMatrix, previousLanguageProvenance, FUNCTION_LANGUAGES } from '../../apps/control-plane/function-builds/languages.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('revision 15 owner matrix is byte-identical and pinned to the source-secrets merge commit', () => {
  assert.equal(LANGUAGE_OWNER_COMMIT, '81f533ebdb98f2903c8503990c11e7a3e4723296');
  assert.equal(languageMatrix.matrixVersion, '15');
  assert.equal(languageProvenance.files.length, 3);
  for (const file of languageProvenance.files) {
    const bytes = readFileSync(file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
    assert.equal(createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'), file.gitBlob);
    if (process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT) assert.deepEqual(bytes,
      execFileSync('git', ['-C', process.env.FALCONE_SERVERLESS_OWNER_CHECKOUT, 'show', `${LANGUAGE_OWNER_COMMIT}:${file.path}`]));
  }
  assert.deepEqual(languageMatrix.profiles.python.evidence.januaryAlphaAllowance.compiler, readPythonOwnerImport().allowance.compiler);
  assert.deepEqual(FUNCTION_LANGUAGES.map(item => item.sourceFile), ['source.py', 'source.js', 'source.ts', 'source.go', 'Function.java', 'Function.cs']);
});

test('the flat control-plane image ships every matrix file required at startup', () => {
  const dockerfile = readFileSync('apps/control-plane/Dockerfile', 'utf8').replace(/\\\n/g, ' ');
  const copies = [...dockerfile.matchAll(/^COPY\s+(.+)$/gm)].map(match => match[1].trim().split(/\s+/));
  for (const path of ['docs/contracts/language-profile-provenance.json', 'docs/contracts/language-profile-matrix.previous.json', 'docs/contracts/language-profile-provenance.previous.json', ...languageProvenance.files.map(file => file.path)]) {
    assert.ok(copies.some(parts => parts.at(-1) === '/docs/contracts/' && parts.slice(0, -1).includes(path)), `${path} must be readable from /app/function-builds/languages.mjs`);
  }
});

test('previous revision 14 has its own immutable owner digest', () => {
  assert.equal(previousLanguageMatrix.matrixVersion, '14');
  assert.equal(previousLanguageProvenance.commit, 'ad8caabe9029240249839b22ed10e3f961fb0c81');
  const bytes = readFileSync('docs/contracts/language-profile-matrix.previous.json');
  assert.equal(previousLanguageProvenance.files[0].sha256, '32e22f2aa88226ee95c7484991b0a58a4490b9c25971884853fa5af3819e2c6e');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), previousLanguageProvenance.files[0].sha256);
  for (const language of FUNCTION_LANGUAGES) {
    assert.deepEqual(language.previousAllowance.compiler, Object.values(previousLanguageMatrix.profiles[language.matrixProfile].evidence)[0].compiler);
  }
});
