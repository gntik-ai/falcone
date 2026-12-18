import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluatePythonAlpha, preflightPythonAlpha, readPythonOwnerImport, sha256 } from '../../scripts/lib/python-wasm-preflight.mjs';

function fixture() {
  const compilerManifest = Buffer.from('synthetic complete compiler manifest');
  const componentBytes = Buffer.from('synthetic component');
  const digest = `sha256:${sha256(componentBytes)}`;
  const toolchain = { python: '3.12.0', compiler: '1.0.0', wasmtime: '49.0.5', wasi: '0.2.0', interface: '0.2.0' };
  const allowance = { profile: 'python-wasi-v1', profileVersion: '1.0.0', scope: 'non-production', decision: 'administrator:2026-12-18:python-january-alpha', securityQualification: 'pending', toolchain, entryPoint: 'run', supportedImports: [], compilerImage: `registry.invalid/compiler@sha256:${sha256(compilerManifest)}`, evidence: [] };
  const files = new Map();
  for (const kind of ['policy-approval', 'compiler-acceptance', 'compatibility']) {
    const bytes = Buffer.from(JSON.stringify({ result: kind === 'compatibility' ? 'passed' : 'approved', decision: allowance.decision, profile: allowance.profile, scope: allowance.scope, compilerImage: allowance.compilerImage, componentDigest: digest, toolchain, imports: [], entryPoint: 'run', fixtureOnly: true }));
    files.set(kind, bytes); allowance.evidence.push({ kind, path: kind, digest: `sha256:${sha256(bytes)}` });
  }
  const manifest = { manifestVersion: '1', artifactDigest: digest, languageProfile: { name: allowance.profile, version: '1.0.0' }, engineVersion: toolchain.wasmtime, wasiVersion: toolchain.wasi, interfaceVersion: toolchain.interface, imports: [], budgets: { fuel: 1, memoryBytes: 65536, timeoutMs: 1, maxHostCalls: 1 }, grants: [], effectiveConfiguration: {}, provenance: { ref: 'fixture-only', digest }, sbom: { ref: 'fixture-only', digest } };
  const projection = { revision: 'r1', runtime_mode: 'wasm', artifact_digest: digest, component_digest: digest, language_profile: manifest.languageProfile, engine_version: manifest.engineVersion, wasi_version: manifest.wasiVersion, interface_version: manifest.interfaceVersion, imports: [], budgets: { fuel: 1, memory_bytes: 65536, timeout_ms: 1, max_host_calls: 1 }, grants: [] };
  return { matrix: readPythonOwnerImport().matrix, allowance, files, installationScope: 'non-production', alphaEnabled: true, compilerManifest, componentBytes, toolchain, entryPoint: 'run', runtime: { manifest, projection }, worker: { engineVersion: manifest.engineVersion, wasiVersion: manifest.wasiVersion, interfaceVersion: manifest.interfaceVersion } };
}

test('frozen owner bytes and revision remain authentic and disabled', () => {
  const owner = readPythonOwnerImport();
  assert.equal(owner.provenance.commit, '9a103abbd1e2e6b7a3ec627df0df2b292206c218');
  assert.equal(owner.provenance.files.find(f => f.path.endsWith('matrix.json')).gitBlob, '0097d13b9ae4bd877df734054cbe69d3305fc7d3');
  assert.equal(sha256(readFileSync(new URL('../../docs/contracts/python-wasm/provenance.json', import.meta.url))), '7ea61dc0febfa6af3fea0c1f25a0d39185b1d9f21de7f690652e23eef73e8d77');
  assert.equal(owner.matrix.profiles.python.status, 'disabled');
  assert.deepEqual(owner.matrix.profiles.python.evidence, {});
  const result = preflightPythonAlpha(fixture());
  assert.equal(result.alphaReady, false);
  assert.ok(result.diagnostics.includes('OWNER_ALLOWANCE_NOT_PUBLISHED'));
  assert.ok(result.diagnostics.includes('COMPILER_PIN_MISSING'));
});
test('synthetic allowance permits scoped policy eligibility only, never live or production readiness', () => {
  const result = evaluatePythonAlpha(fixture());
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.alphaEligible, true);
  assert.equal(result.alphaReady, false);
  assert.equal(result.productionQualified, false);
  assert.equal(result.realComponentVerified, false);
  assert.equal(result.stagingExecuted, false);
});
for (const [name, mutate, code] of [
  ['missing allowance', f => { f.allowance = null; }, 'OWNER_ALLOWANCE_NOT_PUBLISHED'],
  ['production', f => { f.installationScope = 'production'; }, 'INSTALLATION_SCOPE_REJECTED'],
  ['unknown scope', f => { delete f.installationScope; }, 'INSTALLATION_SCOPE_REJECTED'],
  ['alpha off', f => { f.alphaEnabled = false; }, 'ALPHA_SWITCH_OFF'],
  ['digest mismatch', f => { f.compilerManifest = Buffer.from('different'); }, 'COMPILER_DIGEST_MISMATCH'],
  ['wrong profile', f => { f.allowance.profile = 'javascript-wasi-v1'; }, 'INVALID_OWNER_ALLOWANCE'],
  ['wrong profile version', f => { f.allowance.profileVersion = '2.0.0'; }, 'INCOMPATIBLE_WORKER_MAPPING'],
  ['wrong version', f => { f.toolchain = { ...f.toolchain, python: '3.13.0' }; }, 'TOOLCHAIN_MISMATCH'],
  ['unresolved compiler', f => { f.allowance.compilerImage = 'compiler:latest'; }, 'COMPILER_PIN_MISSING'],
  ['unsupported imports', f => { f.runtime.manifest.imports = ['unknown']; }, 'UNSUPPORTED_IMPORTS'],
  ['contradictory projection budgets', f => { f.runtime.projection.budgets.fuel = 100; }, 'INCOMPATIBLE_WORKER_MAPPING'],
  ['incompatible worker', f => { f.worker.engineVersion = '1.0.0'; }, 'INCOMPATIBLE_WORKER_MAPPING'],
  ['contradictory approval', f => { const bytes = Buffer.from('{}'); f.files.set('policy-approval', bytes); f.allowance.evidence[0].digest = `sha256:${sha256(bytes)}`; }, 'INVALID_OWNER_APPROVAL'],
  ['missing component bytes', f => { delete f.componentBytes; }, 'COMPONENT_BYTES_MISSING'],
  ['altered component bytes', f => { f.componentBytes = Buffer.from('changed'); }, 'COMPONENT_DIGEST_MISMATCH'],
  ['changed component', f => { f.runtime.manifest.artifactDigest = `sha256:${'b'.repeat(64)}`; }, 'COMPONENT_EVIDENCE_MISMATCH'],
  ['changed evidence', f => { f.files.set('compatibility', Buffer.from('{}')); }, 'EVIDENCE_DIGEST_MISMATCH'],
  ['generic enabled status', f => { f.matrix.profiles.python.status = 'enabled'; f.allowance = null; }, 'OWNER_ALLOWANCE_NOT_PUBLISHED'],
]) test(`alpha rejects ${name}`, () => {
  const inputs = fixture(); mutate(inputs);
  const result = evaluatePythonAlpha(inputs);
  assert.equal(result.alphaEligible, false);
  assert.equal(result.productionQualified, false);
  assert.ok(result.diagnostics.includes(code), JSON.stringify(result));
});
