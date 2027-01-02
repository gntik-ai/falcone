import test from 'node:test';
import assert from 'node:assert/strict';
import { deployPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { javascriptFixture } from '../support/javascript-component.mjs';
import { fixture, scope, env, clock } from '../support/python-component.mjs';

const options = { env: { ...env, FUNCTIONS_SOURCE_BUILD: 'beta' }, clock, allowSourceBuild: true, expectedLanguage: 'javascript' };
for (const [name, mutate, code] of [
  ['Python component as JavaScript', p => Object.assign(p, fixture()), 'WRONG_PROFILE'],
  ['compiler digest', p => { p.build.compiler.digest = `sha256:${'0'.repeat(64)}`; }, 'COMPILER_DIGEST_MISMATCH'],
  ['compiler tool version', p => { p.build.compiler.tools.jco.version = 'other'; }, 'COMPILER_DIGEST_MISMATCH'],
  ['compiler tool checksum', p => { p.build.compiler.tools.esbuild.sha256 = '0'.repeat(64); }, 'COMPILER_DIGEST_MISMATCH'],
  ['engine', p => { p.build.engine = 'other'; }, 'TOOLCHAIN_MISMATCH'],
  ['wasm tools', p => { p.build.wasmTools = 'other'; }, 'TOOLCHAIN_MISMATCH'],
  ['language', p => { p.build.language = 'typescript'; }, 'TOOLCHAIN_MISMATCH'],
  ['type checking claim', p => { p.build.typeChecked = true; }, 'TOOLCHAIN_MISMATCH'],
  ['imports', p => { p.manifest.imports = []; }, 'UNSUPPORTED_IMPORTS'],
  ['WASI', p => { p.manifest.wasiVersion = '0.2.0'; }, 'TOOLCHAIN_MISMATCH'],
  ['entry point', p => { p.build.entryPoint = 'other'; }, 'ENTRY_POINT_MISMATCH'],
  ['component limit', p => { p.componentBase64 = 'a'.repeat(18 * 1048576 / 3 * 4 + 4); }, 'COMPONENT_TOO_LARGE'],
]) test(`JavaScript refuses invalid ${name} before any database access`, async () => {
  const payload = javascriptFixture();
  mutate(payload);
  await assert.rejects(deployPythonComponent({ query() { assert.fail('database accessed'); } }, scope, payload, options), { code });
});
test('JavaScript component cannot be deployed as Python', async () => {
  await assert.rejects(deployPythonComponent({}, scope, javascriptFixture(), { env, clock }), { code: 'WRONG_PROFILE' });
});
for (const change of [{ FUNCTIONS_SOURCE_BUILD: 'off' }, { FUNCTIONS_INSTALLATION_SCOPE: 'production' }]) test(`JavaScript refuses disabled beta ${JSON.stringify(change)}`, async () => {
  await assert.rejects(deployPythonComponent({}, scope, javascriptFixture(), { ...options, env: { ...options.env, ...change } }), { code: 'JAVASCRIPT_BETA_REFUSED' });
});

for (const tool of ['jco', 'componentizeJs', 'wasiVirt', 'node', 'esbuild', 'libatomic']) test(`JavaScript authenticates the complete ${tool} tool pin`, async () => {
  const payload = javascriptFixture();
  payload.build.compiler.tools[tool].sha256 = 'f'.repeat(64);
  await assert.rejects(deployPythonComponent({}, scope, payload, options), { code: 'COMPILER_DIGEST_MISMATCH' });
});

for (const date of ['2026-12-22']) test(`JavaScript refuses builds outside its allowance on ${date}`, async () => {
  await assert.rejects(deployPythonComponent({}, scope, javascriptFixture(), { ...options, clock: () => new Date(date) }), { code: 'JAVASCRIPT_BETA_REFUSED' });
});

test('component profiles and limits come from the language table', async () => {
  const { FUNCTION_LANGUAGES, componentProfiles, componentLimit } = await import('../../apps/control-plane/function-builds/languages.mjs');
  assert.deepEqual(componentProfiles(true), [...new Set(FUNCTION_LANGUAGES.map(language => language.matrixProfile))]);
  assert.deepEqual(componentProfiles(false), ['python']);
  assert.equal(componentLimit('unknown'), undefined);
  for (const language of FUNCTION_LANGUAGES) {
    assert.equal(componentLimit(language.matrixProfile), language.componentPolicy.componentLimit);
    assert.ok(['python', 'javascript', 'toolchain'].includes(language.componentPolicy.checkVariant));
    if (language.componentPolicy.checkVariant === 'javascript') assert.equal(language.componentPolicy.wasmToolsVersion, '1.240.0');
  }
});

for (const date of ['2027-02-01T00:00:00Z', '2030-01-01']) test(`JavaScript admits builds on ${date}`, async () => {
  await assert.rejects(deployPythonComponent({}, scope, javascriptFixture(), { ...options,
    env: { ...options.env, FUNCTIONS_NATIVE_SIGNING_KEY_PATH: '' }, clock: () => new Date(date) }), { code: 'SIGNING_KEY_INVALID' });
});
