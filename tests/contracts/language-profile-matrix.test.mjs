import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LANGUAGE_OWNER_COMMIT, languageProvenance, languageMatrix, previousLanguageMatrix, previousLanguageProvenance, FUNCTION_LANGUAGES } from '../../apps/control-plane/function-builds/languages.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('revision 18 owner matrix is byte-identical and pinned to the Go, Java and .NET capability merge commit', () => {
  assert.equal(LANGUAGE_OWNER_COMMIT, '7714a6b4165906851058119b96972d2eea117f0c');
  assert.equal(languageMatrix.matrixVersion, '18');
  assert.equal(languageProvenance.files[0].sha256, '0c05ee67279aee873c1ce1f58cfdb1c9089bf59c93ee42d2da4bcbe32433125c');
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
  assert.ok(copies.some(parts => parts.at(-1) === './' && parts.includes('apps/control-plane/function-allowance-date.mjs')), 'the shared date check must ship in /app');
  for (const path of ['docs/contracts/language-profile-provenance.json', 'docs/contracts/language-profile-matrix.previous.json', 'docs/contracts/language-profile-provenance.previous.json', ...languageProvenance.files.map(file => file.path)]) {
    assert.ok(copies.some(parts => parts.at(-1) === '/docs/contracts/' && parts.slice(0, -1).includes(path)), `${path} must be readable from /app/function-builds/languages.mjs`);
  }
});

test('previous revision 17 has its own immutable owner digest', () => {
  assert.equal(previousLanguageMatrix.matrixVersion, '17');
  assert.equal(previousLanguageProvenance.commit, '7aa3cc06786251a278de473908740f0551c1fc17');
  const bytes = readFileSync('docs/contracts/language-profile-matrix.previous.json');
  assert.equal(previousLanguageProvenance.files[0].sha256, 'b7c136d0df21b59244cb8a2f4d7328490e6850925dbf7950dbfbcfedc3f726d3');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), previousLanguageProvenance.files[0].sha256);
  for (const language of FUNCTION_LANGUAGES) {
    assert.deepEqual(language.previousAllowance.compiler, Object.values(previousLanguageMatrix.profiles[language.matrixProfile].evidence)[0].compiler);
  }
});
