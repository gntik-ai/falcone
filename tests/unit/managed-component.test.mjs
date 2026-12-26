import test from 'node:test';
import assert from 'node:assert/strict';
import { deployPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { languageForBuild, languageForRuntime, languageMatrix } from '../../apps/control-plane/function-builds/languages.mjs';
import { builtFunctionPolicy } from '../../apps/control-plane/function-builds/upload.mjs';
import { managedFixture } from '../support/managed-component.mjs';
import { goFixture } from '../support/go-component.mjs';
import { javascriptFixture } from '../support/javascript-component.mjs';
import { fixture, scope, env, clock } from '../support/python-component.mjs';

const buildEnv = { ...env, FUNCTIONS_SOURCE_BUILD: 'beta' };
const as = expectedLanguage => ({ env: buildEnv, clock, allowSourceBuild: true, expectedLanguage });
const noDatabase = { query() { assert.fail('database accessed'); } };
const refused = (payload, options, code) => assert.rejects(deployPythonComponent(noDatabase, scope, payload, options), { code });
// Passing every static check ends at the signing key, the next step before any database access.
const admitted = (payload, options) => refused(payload, { ...options, env: { ...options.env, FUNCTIONS_NATIVE_SIGNING_KEY_PATH: '' } }, 'SIGNING_KEY_INVALID');

for (const name of ['java', 'dotnet']) {
  const language = languageForRuntime(name === 'java' ? 'java:21' : 'dotnet:10');
  const managed = () => managedFixture(name);
  const options = () => as(name);
  test(`${name} uses the owner allowance, fixed entry point and builder budgets`, async () => {
    assert.equal(language.allowance, languageMatrix.profiles[name].evidence[`${name}BuildAllowance`]);
    assert.equal(language.fixedEntryPoint, true);
    assert.equal(language.plainSettings, false);
    assert.equal(language.sourceFile, name === 'java' ? 'Function.java' : 'Function.cs');
    if (name === 'dotnet') assert.equal(language.catalogVersion, language.allowance.compiler.tools.dotnet.version);
    assert.equal(builtFunctionPolicy({ language: name }).budgets.fuel, name === 'java' ? 220000000 : 500000000);
    assert.equal(builtFunctionPolicy({ language: name }).budgets.maxHostCalls, name === 'java' ? 201 : 1024);
    await admitted(managed(), options());
  });

  test(`${name} enforces its own import policy`, async () => {
    const payload = managed();
    payload.manifest.imports.pop();
    if (name === 'java') await refused(payload, options(), 'UNSUPPORTED_IMPORTS');
    else await admitted(payload, options());
  });
  if (name === 'java') test('Java authenticates the JavaScript profile claim', async () => {
    const payload = managed();
    payload.build.javascriptProfile = 'other';
    await refused(payload, options(), 'TOOLCHAIN_MISMATCH');
  });

  for (const [caseName, mutate, code] of [
    ['compiler digest', p => { p.build.compiler.digest = `sha256:${'0'.repeat(64)}`; }, 'COMPILER_DIGEST_MISMATCH'],
    ['recipe digest', p => { p.build.compiler.recipeDigest = `sha256:${'0'.repeat(64)}`; }, 'COMPILER_DIGEST_MISMATCH'],
    ['compiler kind', p => { p.build.compiler.kind = 'image'; }, 'COMPILER_DIGEST_MISMATCH'],
    ['language claim', p => { p.build.language = 'wrong'; }, 'TOOLCHAIN_MISMATCH'],
    ['engine claim', p => { p.build.engine = 'TinyGo'; }, 'TOOLCHAIN_MISMATCH'],
    ['type checking claim', p => { p.build.typeChecked = false; }, 'TOOLCHAIN_MISMATCH'],
    ['wasm tools', p => { p.build.wasmTools = 'wrong'; }, 'TOOLCHAIN_MISMATCH'],
    ['Wasmtime', p => { p.build.wasmtimeVersion = 'other'; }, 'TOOLCHAIN_MISMATCH'],
    ['WASI', p => { p.manifest.wasiVersion = 'wrong'; }, 'TOOLCHAIN_MISMATCH'],
    ['extra import', p => { p.manifest.imports.push('wasi:sockets/tcp@0.2.0'); }, 'UNSUPPORTED_IMPORTS'],
    ['repeated import', p => { p.manifest.imports.push(p.manifest.imports[0]); }, 'UNSUPPORTED_IMPORTS'],
    ['missing import list', p => { delete p.manifest.imports; }, 'UNSUPPORTED_IMPORTS'],
    ['entry point', p => { p.build.entryPoint = 'other'; }, 'ENTRY_POINT_MISMATCH'],
    ['missing wrapper', p => { p.build.wrapper = null; }, 'INVALID_WRAPPER_EVIDENCE'],
    ['component limit', p => { p.componentBase64 = 'a'.repeat(18 * 1048576 / 3 * 4 + 4); }, 'COMPONENT_TOO_LARGE'],
  ]) test(`${language.builderLanguage} refuses invalid ${caseName}`, async () => {
    const payload = managed();
    mutate(payload);
    await refused(payload, options(), code);
  });

  for (const tool of Object.keys(language.allowance.compiler.tools)) test(`${name} authenticates the ${tool} tool pin`, async () => {
    const payload = managed();
    payload.build.compiler.tools[tool].version = 'other';
    await refused(payload, options(), 'COMPILER_DIGEST_MISMATCH');
  });

  const components = { python: () => fixture(), javascript: () => javascriptFixture('javascript'),
    typescript: () => javascriptFixture('typescript'), go: () => goFixture(), java: () => managedFixture('java'), dotnet: () => managedFixture('dotnet') };
  for (const [from, to] of Object.keys(components).filter(other => other !== name).flatMap(other => [[name, other], [other, name]])) {
    test(`a ${from} component sent as ${to} is refused`, async () => {
      await refused(components[from](), to === 'python' ? { env: buildEnv, clock } : as(to), 'WRONG_PROFILE');
      const relabelled = components[from]();
      const target = languageForBuild(to);
      relabelled.profile = target.matrixProfile;
      relabelled.build.profile = target.profile.id;
      relabelled.manifest.languageProfile = { name: target.matrixProfile, version: target.profile.toolchainVersion };
      await refused(relabelled, as(to), 'COMPILER_DIGEST_MISMATCH');
    });
  }

  for (const change of [{ FUNCTIONS_SOURCE_BUILD: 'off' }, { FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { FUNCTIONS_NATIVE_ALPHA: 'false' }]) {
    test(`${name} is refused with ${JSON.stringify(change)}`, async () => {
      await refused(managed(), { ...options(), env: { ...buildEnv, ...change } }, language.componentPolicy.refusalCode);
    });
  }
  for (const date of ['2026-12-22', '2027-02-01']) test(`${name} is refused outside its allowance on ${date}`, async () => {
    await refused(managed(), { ...options(), clock: () => new Date(date) }, language.componentPolicy.refusalCode);
  });
  for (const date of ['2026-12-23', '2027-01-31']) test(`${name} is admitted inside its allowance on ${date}`, async () => {
    await admitted(managed(), { ...options(), clock: () => new Date(date) });
  });

}
