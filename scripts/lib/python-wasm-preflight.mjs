import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import { validateRuntimeManifest, validateRuntimeProjection } from '../../apps/control-plane/revision-runtime-manifest.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const root = new URL('../../docs/contracts/python-wasm/', import.meta.url);
const exact = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value);
const decision = 'administrator:2026-12-18:python-january-alpha';

export function readPythonOwnerImport() {
  const provenance = JSON.parse(readFileSync(new URL('provenance.json', root)));
  if (provenance.repository !== 'gntik-ai/falcone-serverless' || !/^[a-f0-9]{40}$/.test(provenance.commit)) throw new Error('INVALID_OWNER_PROVENANCE');
  const files = new Map();
  for (const file of provenance.files) {
    if (!/^docs\/[\w./-]+$/.test(file.path) || file.path.split('/').includes('..') || files.has(file.path)) throw new Error('INVALID_OWNER_PATH');
    const bytes = readFileSync(new URL(`upstream/${file.path}`, root));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (sha256(bytes) !== file.sha256 || blob !== file.gitBlob) throw new Error(`OWNER_DIGEST_MISMATCH: ${file.path}`);
    files.set(file.path, bytes);
  }
  const json = path => JSON.parse(files.get(path));
  const matrix = json('docs/contracts/language-profile-matrix.json');
  const validate = new Ajv2020({ strict: false }).compile(json('docs/contracts/language-profile-matrix.schema.json'));
  if (!validate(matrix)) throw new Error('INVALID_OWNER_MATRIX');
  return { provenance, files, matrix, allowance: files.has('docs/contracts/python-alpha-allowance.json') ? json('docs/contracts/python-alpha-allowance.json') : null };
}

// Policy evaluation is also usable by synthetic tests; it never grants live readiness.
export function evaluatePythonAlpha({ matrix, allowance, files = new Map(), installationScope, alphaEnabled, runtime, compilerManifest, componentBytes, toolchain, entryPoint, worker }) {
  const diagnostics = [];
  const add = code => diagnostics.push(code);
  if (!allowance) add('OWNER_ALLOWANCE_NOT_PUBLISHED');
  if (!allowance?.compilerImage || !compilerManifest) add('COMPILER_PIN_MISSING');
  if (installationScope !== 'non-production') add('INSTALLATION_SCOPE_REJECTED');
  if (alphaEnabled !== true) add('ALPHA_SWITCH_OFF');
  const profile = matrix?.profiles?.python;
  if (profile?.id !== 'python-wasi-v1') add('WRONG_PROFILE');
  if (!componentBytes) add('COMPONENT_BYTES_MISSING');
  else if (`sha256:${sha256(componentBytes)}` !== runtime?.manifest?.artifactDigest) add('COMPONENT_DIGEST_MISMATCH');
  if (allowance) {
    if (allowance.profile !== 'python-wasi-v1' || allowance.scope !== 'non-production' || allowance.decision !== decision || allowance.securityQualification !== 'pending') add('INVALID_OWNER_ALLOWANCE');
    const versions = allowance.toolchain;
    if (versions && exact(profile?.wasmtimeVersion) && versions.wasmtime !== profile.wasmtimeVersion) add('TOOLCHAIN_MISMATCH');
    if (!versions || !['python', 'compiler', 'wasmtime', 'wasi', 'interface'].every(key => exact(versions[key])) || !isDeepStrictEqual(toolchain, versions)) add('TOOLCHAIN_MISMATCH');
    if (!exact(allowance.profileVersion)) add('WRONG_PROFILE_VERSION');
    if (!allowance.entryPoint || entryPoint !== allowance.entryPoint) add('ENTRY_POINT_MISMATCH');
    if (!Array.isArray(allowance.supportedImports) || !runtime?.manifest?.imports?.every(value => allowance.supportedImports.includes(value))) add('UNSUPPORTED_IMPORTS');
    if (!/^.+@sha256:[a-f0-9]{64}$/.test(allowance.compilerImage ?? '')) add('COMPILER_PIN_MISSING');
    else if (compilerManifest && allowance.compilerImage.split('@sha256:')[1] !== sha256(compilerManifest)) add('COMPILER_DIGEST_MISMATCH');
    if (!Array.isArray(allowance.evidence) || !['policy-approval', 'compiler-acceptance', 'compatibility'].every(kind => allowance.evidence.some(e => e.kind === kind))) add('OWNER_EVIDENCE_MISSING');
    for (const evidence of allowance.evidence ?? []) {
      const bytes = files.get(evidence.path);
      if (!bytes || evidence.digest !== `sha256:${sha256(bytes)}`) { add('EVIDENCE_DIGEST_MISMATCH'); continue; }
      if (['policy-approval', 'compiler-acceptance'].includes(evidence.kind)) {
        try {
          const approval = JSON.parse(bytes);
          if (approval.result !== 'approved' || approval.decision !== decision || approval.profile !== allowance.profile || approval.scope !== allowance.scope || (evidence.kind === 'compiler-acceptance' && approval.compilerImage !== allowance.compilerImage)) add('INVALID_OWNER_APPROVAL');
        } catch { add('INVALID_OWNER_APPROVAL'); }
      }
      if (evidence.kind === 'compatibility') {
        try {
          const measured = JSON.parse(bytes);
          if (measured.result !== 'passed' || measured.compilerImage !== allowance.compilerImage || measured.componentDigest !== runtime?.manifest?.artifactDigest || !isDeepStrictEqual(measured.toolchain, versions) || !isDeepStrictEqual(measured.imports, runtime?.manifest?.imports) || measured.entryPoint !== entryPoint) add('COMPONENT_EVIDENCE_MISMATCH');
        } catch { add('COMPONENT_EVIDENCE_MISMATCH'); }
      }
    }
    try {
      validateRuntimeManifest({ artifact_digest: runtime?.projection?.artifact_digest }, runtime?.manifest);
      validateRuntimeProjection(runtime.projection);
      const m = runtime.manifest;
      const p = runtime.projection;
      const expected = {
        artifact_digest: m.artifactDigest, component_digest: m.artifactDigest,
        language_profile: m.languageProfile, engine_version: m.engineVersion,
        wasi_version: m.wasiVersion, interface_version: m.interfaceVersion,
        imports: m.imports, grants: m.grants,
        budgets: { fuel: m.budgets.fuel, memory_bytes: m.budgets.memoryBytes,
          timeout_ms: m.budgets.timeoutMs, max_host_calls: m.budgets.maxHostCalls },
      };
      const matchesProjection = Object.entries(expected).every(([key, value]) => isDeepStrictEqual(p[key], value));
      const matchesProfile = m.languageProfile.name === allowance.profile && m.languageProfile.version === allowance.profileVersion;
      const matchesToolchain = m.engineVersion === versions.wasmtime && m.wasiVersion === versions.wasi && m.interfaceVersion === versions.interface;
      const matchesWorker = isDeepStrictEqual(worker, { engineVersion: m.engineVersion, wasiVersion: m.wasiVersion, interfaceVersion: m.interfaceVersion });
      if (p.runtime_mode !== 'wasm' || !matchesProjection || !matchesProfile || !matchesToolchain || !matchesWorker) add('INCOMPATIBLE_WORKER_MAPPING');
    } catch { add('INCOMPATIBLE_WORKER_MAPPING'); }
  }
  return { implementationDelivered: true, alphaEligible: diagnostics.length === 0, alphaReady: false, realComponentVerified: false, stagingExecuted: false, productionQualified: false, diagnostics: [...new Set(diagnostics)] };
}

export function preflightPythonAlpha(inputs = {}) {
  try {
    const owner = readPythonOwnerImport();
    const report = evaluatePythonAlpha({ ...inputs, ...owner });
    if (owner.allowance && (owner.allowance.fixtureOnly === true || (owner.allowance.evidence ?? []).map(e => owner.files.get(e.path)).filter(Boolean).some(bytes => /fixture-only|\"fixtureOnly\"\s*:\s*true/.test(bytes.toString())))) {
      report.diagnostics.push('SYNTHETIC_OWNER_EVIDENCE');
      report.alphaEligible = false;
    }
    return { ...report, alphaReady: report.alphaEligible, realComponentVerified: report.alphaEligible, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files, compilerReference: owner.allowance?.compilerImage ?? null };
  } catch (error) {
    return { implementationDelivered: true, alphaEligible: false, alphaReady: false, realComponentVerified: false, stagingExecuted: false, productionQualified: false, diagnostics: [error.message] };
  }
}
