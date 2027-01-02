import test from 'node:test';
import assert from 'node:assert/strict';
import { deployPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { languageForRuntime, languageMatrix } from '../../apps/control-plane/function-builds/languages.mjs';
import { builtFunctionPolicy } from '../../apps/control-plane/function-builds/upload.mjs';
import { goFixture } from '../support/go-component.mjs';
import { javascriptFixture } from '../support/javascript-component.mjs';
import { fixture, scope, env, clock } from '../support/python-component.mjs';

const buildEnv = { ...env, FUNCTIONS_SOURCE_BUILD: 'beta' };
const as = expectedLanguage => ({ env: buildEnv, clock, allowSourceBuild: true, expectedLanguage });
const noDatabase = { query() { assert.fail('database accessed'); } };
const refused = (payload, options, code) => assert.rejects(deployPythonComponent(noDatabase, scope, payload, options), { code });
// Passing every static check ends at the signing key, the next step before any database access.
const admitted = (payload, options = as('go')) => refused(payload, { ...options, env: { ...options.env, FUNCTIONS_NATIVE_SIGNING_KEY_PATH: '' } }, 'SIGNING_KEY_INVALID');

test('the Go table entry uses the owner allowance, a fixed Main and its own budgets', () => {
  const go = languageForRuntime('go:1.26');
  assert.equal(go.allowance, languageMatrix.profiles.go.evidence.goBuildAllowance);
  assert.equal(go.allowance.compiler.kind, 'toolchain');
  assert.deepEqual([go.builderLanguage, go.sourceFile, go.entryPoint, go.fixedEntryPoint, go.plainSettings],
    ['go', 'source.go', 'Main', true, true]);
  assert.equal(go.componentPolicy.wasmToolsVersion, go.allowance.compiler.tools.wasm_tools.version);
  assert.equal(go.componentPolicy.componentLimit, 18 * 1048576);
  assert.match(go.starterExample, /func Main\(params map\[string\]any\) \(any, error\)/);
  assert.equal(builtFunctionPolicy({ language: 'go' }).budgets.maxHostCalls, 1024);
  for (const language of ['python', 'javascript', 'typescript']) assert.equal(builtFunctionPolicy({ language }).budgets.maxHostCalls, 1024);
});

test('a Go component with a subset of the allowed imports passes the static checks', async () => {
  await admitted(goFixture());
  const all = goFixture();
  all.manifest.imports = [...languageMatrix.profiles.go.evidence.goBuildAllowance.imports];
  await admitted(all);
});

for (const [name, mutate, code] of [
  ['compiler digest', p => { p.build.compiler.digest = `sha256:${'0'.repeat(64)}`; }, 'COMPILER_DIGEST_MISMATCH'],
  ['recipe digest', p => { p.build.compiler.recipeDigest = `sha256:${'0'.repeat(64)}`; }, 'COMPILER_DIGEST_MISMATCH'],
  ['compiler kind', p => { p.build.compiler.kind = 'image'; }, 'COMPILER_DIGEST_MISMATCH'],
  ['language claim', p => { p.build.language = 'go'; }, 'TOOLCHAIN_MISMATCH'],
  ['engine claim', p => { p.build.engine = 'TinyGo'; }, 'TOOLCHAIN_MISMATCH'],
  ['type checking claim', p => { p.build.typeChecked = false; }, 'TOOLCHAIN_MISMATCH'],
  ['wasm tools', p => { p.build.wasmTools = '1.240.0'; }, 'TOOLCHAIN_MISMATCH'],
  ['Wasmtime', p => { p.build.wasmtimeVersion = 'other'; }, 'TOOLCHAIN_MISMATCH'],
  ['WASI', p => { p.manifest.wasiVersion = 'none'; }, 'TOOLCHAIN_MISMATCH'],
  ['extra import', p => { p.manifest.imports.push('wasi:sockets/tcp@0.2.0'); }, 'UNSUPPORTED_IMPORTS'],
  ['repeated import', p => { p.manifest.imports.push(p.manifest.imports[0]); }, 'UNSUPPORTED_IMPORTS'],
  ['missing import list', p => { delete p.manifest.imports; }, 'UNSUPPORTED_IMPORTS'],
  ['entry point', p => { p.build.entryPoint = 'other'; }, 'ENTRY_POINT_MISMATCH'],
  ['missing wrapper', p => { p.build.wrapper = null; }, 'INVALID_WRAPPER_EVIDENCE'],
  ['component limit', p => { p.componentBase64 = 'a'.repeat(18 * 1048576 / 3 * 4 + 4); }, 'COMPONENT_TOO_LARGE'],
]) test(`Go refuses invalid ${name}`, async () => {
  const payload = goFixture();
  mutate(payload);
  await refused(payload, as('go'), code);
});

for (const tool of ['tinygo', 'go', 'wasm_tools', 'binaryen']) test(`Go authenticates the ${tool} tool pin`, async () => {
  const payload = goFixture();
  payload.build.compiler.tools[tool].version = 'other';
  await refused(payload, as('go'), 'COMPILER_DIGEST_MISMATCH');
});

const components = { python: () => fixture(), javascript: () => javascriptFixture('javascript'),
  typescript: () => javascriptFixture('typescript'), go: () => goFixture() };
for (const [from, to] of ['python', 'javascript', 'typescript'].flatMap(other => [['go', other], [other, 'go']])) {
  test(`a ${from} component sent as ${to} is refused`, async () => {
    await refused(components[from](), to === 'python' ? { env: buildEnv, clock } : as(to), 'WRONG_PROFILE');
  });
}

for (const change of [{ FUNCTIONS_SOURCE_BUILD: 'off' }, { FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { FUNCTIONS_NATIVE_ALPHA: 'false' }]) {
  test(`Go is refused with ${JSON.stringify(change)}`, async () => {
    await refused(goFixture(), { ...as('go'), env: { ...buildEnv, ...change } }, 'GO_BETA_REFUSED');
  });
}
for (const date of ['2026-12-22']) test(`Go is refused outside its allowance on ${date}`, async () => {
  await refused(goFixture(), { ...as('go'), clock: () => new Date(date) }, 'GO_BETA_REFUSED');
});
for (const date of ['2026-12-23', '2027-01-31', '2027-02-01T00:00:00Z', '2030-01-01']) test(`Go is admitted inside its allowance on ${date}`, async () => {
  await admitted(goFixture(), { ...as('go'), clock: () => new Date(date) });
});
