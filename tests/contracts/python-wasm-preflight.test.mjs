import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { evaluatePythonAlpha, preflightPythonAlpha, readPythonOwnerImport, sha256, ownerCommit } from '../../scripts/lib/python-wasm-preflight.mjs';

const inside = () => new Date('2027-01-15T00:00:00Z');
function fixture() {
  const { matrix } = readPythonOwnerImport();
  const p = matrix.profiles.python;
  const a = p.evidence.januaryAlphaAllowance;
  const c = a.compiler;
  return { matrix, installationScope: 'non-production', alphaEnabled: true, clock: inside,
    request: { profile: p.id, version: p.toolchainVersion, wasmtimeVersion: p.wasmtimeVersion,
      compilerImage: c.image, componentDigest: c.componentDigest, componentSize: c.componentSize,
      imports: [...a.imports], entryPoint: a.entryPoint } };
}

test('frozen revision 7 owner bytes and provenance are authentic', () => {
  const owner = readPythonOwnerImport();
  assert.equal(owner.provenance.commit, ownerCommit);
  assert.equal(sha256(readFileSync('docs/contracts/python-wasm/provenance.json')), '1d9a6e4f9fe84599b3c81dd17226696a5f13a894de8a0c4ad7b39f0085c1303a');
  assert.equal(owner.matrix.matrixVersion, '7');
  assert.equal(owner.provenance.files.length, 4);
  assert.equal(owner.provenance.files.find(f => f.path.endsWith('matrix.json')).gitBlob, '05acc0b2d8120f61656c3b2af232adce435c5443');
  assert.equal(owner.matrix.profiles.python.status, 'disabled');
  assert.equal(owner.allowance.readiness, 'pinned');
});
test('real imported allowance inside window permits eligibility with all eight imports, never readiness', () => {
  const inputs = fixture();
  assert.equal(inputs.request.imports.length, 8);
  const result = preflightPythonAlpha(inputs);
  assert.equal(result.alphaEligible, true);
  assert.deepEqual(result.diagnostics, ['COMPONENT_BYTES_MISSING']);
  for (const field of ['alphaReady', 'realComponentVerified', 'rawCompilerManifestVerified', 'stagingExecuted', 'productionQualified']) assert.equal(result[field], false);
  assert.equal(result.compilerReference, inputs.request.compilerImage);
  assert.equal(result.componentDigest, inputs.request.componentDigest);
  assert.equal(result.componentSize, 18361759);
  assert.equal(result.windowStart, '2026-12-23');
  assert.equal(result.windowEndExclusive, '2027-02-01');
});
for (const date of ['2026-12-23T00:00:00Z', '2026-12-27T00:00:00Z', '2026-12-28T00:00:00Z', '2027-01-31T23:59:59Z', '2027-02-01T00:00:00Z', '2030-01-01']) test(`window accepts ${date}`, () => {
  assert.equal(preflightPythonAlpha({ ...fixture(), clock: () => new Date(date) }).alphaEligible, true);
});
for (const date of ['2026-12-22T00:00:00Z']) test(`real imported window rejects ${date}`, () => {
  const result = preflightPythonAlpha({ ...fixture(), clock: () => new Date(date) });
  assert.equal(result.alphaEligible, false);
  assert.deepEqual(result.diagnostics, ['OUTSIDE_ALPHA_WINDOW', 'COMPONENT_BYTES_MISSING']);
});
for (const [name, mutate, code] of [
  ['missing allowance and disabled without allowance', f => { f.matrix.profiles.python.evidence = {}; }, 'OWNER_ALLOWANCE_NOT_PUBLISHED'],
  ['previous matrix revision', f => { f.matrix.matrixVersion = '6'; }, 'INVALID_OWNER_MATRIX'],
  ['production', f => { f.installationScope = 'production'; }, 'INSTALLATION_SCOPE_REJECTED'],
  ['unknown scope', f => { delete f.installationScope; }, 'INSTALLATION_SCOPE_REJECTED'],
  ['alpha off', f => { f.alphaEnabled = false; }, 'ALPHA_SWITCH_OFF'],
  ['missing date', f => { f.clock = () => undefined; }, 'OUTSIDE_ALPHA_WINDOW'],
  ['invalid date', f => { f.clock = () => new Date('invalid'); }, 'OUTSIDE_ALPHA_WINDOW'],
  ['missing start', f => { delete f.matrix.profiles.python.evidence.januaryAlphaAllowance.windowStart; }, 'OUTSIDE_ALPHA_WINDOW'],
  ['before window', f => { f.clock = () => new Date('2026-12-22T23:59:59Z'); }, 'OUTSIDE_ALPHA_WINDOW'],
  ['wrong profile', f => { f.request.profile = 'javascript-wasi-v1'; }, 'WRONG_PROFILE'],
  ['wrong profile version', f => { f.request.version = '0.25.2'; }, 'WRONG_PROFILE_VERSION'],
  ['wrong engine version', f => { f.request.wasmtimeVersion = '1.0.0'; }, 'TOOLCHAIN_MISMATCH'],
  ['digest mismatch', f => { f.request.compilerImage += '0'; }, 'COMPILER_DIGEST_MISMATCH'],
  ['unresolved compiler', f => { f.matrix.profiles.python.evidence.januaryAlphaAllowance.compiler.image = 'compiler:latest'; }, 'COMPILER_PIN_MISSING'],
  ['unlisted host import', f => { f.request.imports.push('falcone:host/unknown@0.2.0'); }, 'UNSUPPORTED_IMPORTS'],
  ['wrong interface version', f => { f.request.imports = ['falcone:host/storage@0.1.0']; }, 'UNSUPPORTED_IMPORTS'],
  ['base-only compiler', f => { const c = f.matrix.profiles.python.evidence.januaryAlphaAllowance.compiler; f.request.compilerImage = c.image = c.baseImage; }, 'BASE_ONLY_COMPILER'],
  ['base digest under another repository', f => { const c = f.matrix.profiles.python.evidence.januaryAlphaAllowance.compiler; f.request.compilerImage = c.image = `registry.invalid/compiler@${c.baseImage.split('@')[1]}`; }, 'BASE_ONLY_COMPILER'],
  ['pending publication', f => { const a = f.matrix.profiles.python.evidence.januaryAlphaAllowance; a.readiness = 'pending-publication'; a.compiler = null; }, 'OWNER_READINESS_NOT_PINNED'],
  ['null compiler', f => { f.matrix.profiles.python.evidence.januaryAlphaAllowance.compiler = null; }, 'COMPILER_PIN_MISSING'],
  ['wrong component digest', f => { f.request.componentDigest = `sha256:${'b'.repeat(64)}`; }, 'COMPONENT_EVIDENCE_MISMATCH'],
  ['wrong component size', f => { f.request.componentSize++; }, 'COMPONENT_EVIDENCE_MISMATCH'],
  ['altered component bytes', f => { f.componentBytes = Buffer.from('changed'); }, 'COMPONENT_DIGEST_MISMATCH'],
  ['request scope override', f => { f.installationScope = 'production'; f.request.installationScope = 'non-production'; f.request.alphaOptIn = true; }, 'INSTALLATION_SCOPE_REJECTED'],
  ['request opt-in override', f => { f.alphaEnabled = false; f.request.alphaOptIn = true; }, 'ALPHA_SWITCH_OFF'],
]) test(`alpha rejects ${name}`, () => {
  const inputs = fixture(); mutate(inputs);
  const result = evaluatePythonAlpha(inputs);
  assert.equal(result.alphaEligible, false);
  assert.equal(result.alphaReady, false);
  assert.ok(result.diagnostics.includes(code), JSON.stringify(result));
});

test('changed imported byte fails closed', () => {
  const path = mkdtempSync('.python-import-test-');
  try {
    cpSync('docs/contracts/python-wasm', path, { recursive: true });
    const matrixPath = `${path}/upstream/docs/contracts/language-profile-matrix.json`;
    writeFileSync(matrixPath, `${readFileSync(matrixPath)} `);
    assert.throws(() => readPythonOwnerImport(pathToFileURL(`${process.cwd()}/${path}/`)), /OWNER_DIGEST_MISMATCH/);
  } finally { rmSync(path, { recursive: true, force: true }); }
});

test('runtime manifest and worker mapping accept all eight interfaces', () => {
  const f = fixture();
  const r = f.request;
  const manifest = { manifestVersion: '1', artifactDigest: r.componentDigest, languageProfile: { name: r.profile, version: r.version }, engineVersion: r.wasmtimeVersion, wasiVersion: '0.2.0', interfaceVersion: '0.2.0', imports: r.imports, budgets: { fuel: 1, memoryBytes: 65536, timeoutMs: 1, maxHostCalls: 1 }, grants: [], effectiveConfiguration: {}, provenance: { ref: 'test-only', digest: r.componentDigest }, sbom: { ref: 'test-only', digest: r.componentDigest } };
  const projection = { revision: 'r1', runtime_mode: 'wasm', artifact_digest: r.componentDigest, component_digest: r.componentDigest, language_profile: manifest.languageProfile, engine_version: r.wasmtimeVersion, wasi_version: '0.2.0', interface_version: '0.2.0', imports: r.imports, budgets: { fuel: 1, memory_bytes: 65536, timeout_ms: 1, max_host_calls: 1 }, grants: [] };
  f.runtime = { manifest, projection };
  f.worker = { engineVersion: r.wasmtimeVersion, wasiVersion: '0.2.0', interfaceVersion: '0.2.0' };
  assert.equal(evaluatePythonAlpha(f).alphaEligible, true);
  projection.budgets.fuel = 100;
  assert.ok(evaluatePythonAlpha(f).diagnostics.includes('INCOMPATIBLE_WORKER_MAPPING'));
  projection.budgets.fuel = 1;
  f.worker.engineVersion = '1.0.0';
  assert.equal(evaluatePythonAlpha(f).alphaEligible, false);
});

test('seed preflight accepts the pinned json-transform component on December 23', async () => {
  const { requirePythonAlpha } = await import('../../apps/control-plane/functions-api/revisions/python-component.mjs');
  const { deriveAlphaProofBuild } = await import('../../scripts/lib/alpha-proof-component.mjs');
  const { recordedComponent } = await import('../support/alpha-proof-oci.mjs');
  const component = recordedComponent();
  assert.equal(component.record.ownerInputs.commit, 'd7ced5210902eea6ceb76faa2b6eebbceda5c248');
  assert.equal(component.record.fixture.commit, '7b911fb8d266e23cbbf8f07df9298196a74a61f4');
  assert.equal(deriveAlphaProofBuild(component.record, component.bytes).ownerCommit, ownerCommit);
  assert.doesNotThrow(() => requirePythonAlpha({
    FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true',
  }, () => new Date('2026-12-23T00:00:00Z')));
});
