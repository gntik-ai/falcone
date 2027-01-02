import { functionAllowanceDateAccepted } from './function-allowance-date.mjs';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Ajv2020 from 'ajv/dist/2020.js';
import { validateRuntimeManifest, validateRuntimeProjection } from './revision-runtime-manifest.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const root = new URL('../../docs/contracts/python-wasm/', import.meta.url);
export const ownerCommit = '161ca217d7cd49606900581af3c5ef9b525cc1d9';

export function readPythonOwnerImport(importRoot = root) {
  const provenance = JSON.parse(readFileSync(new URL('provenance.json', importRoot)));
  if (provenance.repository !== 'gntik-ai/falcone-serverless' || provenance.commit !== ownerCommit) throw new Error('INVALID_OWNER_PROVENANCE');
  const files = new Map();
  for (const file of provenance.files) {
    if (!/^docs\/[\w./-]+$/.test(file.path) || file.path.split('/').includes('..') || files.has(file.path)) throw new Error('INVALID_OWNER_PATH');
    const bytes = readFileSync(new URL(`upstream/${file.path}`, importRoot));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (sha256(bytes) !== file.sha256 || blob !== file.gitBlob) throw new Error(`OWNER_DIGEST_MISMATCH: ${file.path}`);
    files.set(file.path, bytes);
  }
  const json = path => JSON.parse(files.get(path));
  const matrix = json('docs/contracts/language-profile-matrix.json');
  const validate = new Ajv2020({ strict: false }).compile(json('docs/contracts/language-profile-matrix.schema.json'));
  if (!validate(matrix)) throw new Error('INVALID_OWNER_MATRIX');
  return { provenance, files, matrix, allowance: matrix.profiles.python.evidence.januaryAlphaAllowance ?? null };
}

// Installation configuration and the injected platform clock are separate from request data.
export function evaluatePythonAlpha({ matrix, installationScope, alphaEnabled, clock = () => new Date(), request = {}, runtime, componentBytes, worker }) {
  const diagnostics = [];
  const add = code => diagnostics.push(code);
  const profile = matrix?.profiles?.python;
  const allowance = profile?.evidence?.januaryAlphaAllowance;
  const compiler = allowance?.compiler;
  const instant = clock();
  const date = instant instanceof Date && Number.isFinite(instant.getTime()) ? instant.toISOString().slice(0, 10) : null;
  const schema = JSON.parse(readFileSync(new URL('upstream/docs/contracts/language-profile-matrix.schema.json', root)));
  if (!new Ajv2020({ strict: false }).compile(schema)(matrix) || matrix?.matrixVersion !== '7') add('INVALID_OWNER_MATRIX');
  if (!allowance) add('OWNER_ALLOWANCE_NOT_PUBLISHED');
  if (installationScope !== 'non-production') add('INSTALLATION_SCOPE_REJECTED');
  if (alphaEnabled !== true) add('ALPHA_SWITCH_OFF');
  if (!functionAllowanceDateAccepted(instant, allowance)) add('OUTSIDE_ALPHA_WINDOW');
  if (allowance?.readiness !== 'pinned') add('OWNER_READINESS_NOT_PINNED');
  if (!compiler || !/^.+@sha256:[a-f0-9]{64}$/.test(compiler.image ?? '')) add('COMPILER_PIN_MISSING');
  if (compiler && (compiler.image === compiler.baseImage || compiler.image?.split('@')[1] === compiler.baseImage?.split('@')[1])) add('BASE_ONLY_COMPILER');
  if (request.profile !== profile?.id || request.profile !== 'python-wasi-v1') add('WRONG_PROFILE');
  if (request.version !== profile?.toolchainVersion) add('WRONG_PROFILE_VERSION');
  if (request.wasmtimeVersion !== profile?.wasmtimeVersion) add('TOOLCHAIN_MISMATCH');
  if (!compiler || request.compilerImage !== compiler.image) add('COMPILER_DIGEST_MISMATCH');
  if (!compiler || request.componentDigest !== compiler.componentDigest || request.componentSize !== compiler.componentSize) add('COMPONENT_EVIDENCE_MISMATCH');
  if (request.entryPoint !== allowance?.entryPoint) add('ENTRY_POINT_MISMATCH');
  if (!Array.isArray(request.imports) || !request.imports.every(value => allowance?.imports?.includes(value))) add('UNSUPPORTED_IMPORTS');
  if (runtime) {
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
      const matchesProfile = m.languageProfile.name === request.profile && m.languageProfile.version === request.version;
      const matchesToolchain = m.engineVersion === request.wasmtimeVersion && m.wasiVersion === profile.wasiVersion && m.interfaceVersion === '0.2.0';
      const matchesWorker = isDeepStrictEqual(worker, { engineVersion: m.engineVersion, wasiVersion: m.wasiVersion, interfaceVersion: m.interfaceVersion });
      if (p.runtime_mode !== 'wasm' || !matchesProjection || !matchesProfile || !matchesToolchain || !matchesWorker || m.artifactDigest !== request.componentDigest || !isDeepStrictEqual(m.imports, request.imports)) add('INCOMPATIBLE_WORKER_MAPPING');
    } catch { add('INCOMPATIBLE_WORKER_MAPPING'); }
  }
  const alphaEligible = diagnostics.length === 0;
  if (!componentBytes) add('COMPONENT_BYTES_MISSING');
  else if (`sha256:${sha256(componentBytes)}` !== compiler?.componentDigest || componentBytes.length !== compiler?.componentSize) add('COMPONENT_DIGEST_MISMATCH');
  // Artifact execution, raw compiler manifest authentication and staging require separate operator evidence.
  return { implementationDelivered: true, alphaEligible: alphaEligible && !diagnostics.includes('COMPONENT_DIGEST_MISMATCH'), alphaReady: false, realComponentVerified: false, rawCompilerManifestVerified: false, stagingExecuted: false, productionQualified: false, date, windowStart: allowance?.windowStart ?? null, windowEndExclusive: allowance?.windowEndExclusive ?? null, diagnostics: [...new Set(diagnostics)] };
}

export function preflightPythonAlpha(inputs = {}) {
  try {
    const owner = readPythonOwnerImport();
    const report = evaluatePythonAlpha({ ...inputs, matrix: owner.matrix });
    return { ...report, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files, compilerReference: owner.allowance?.compiler?.image ?? null, componentDigest: owner.allowance?.compiler?.componentDigest ?? null, componentSize: owner.allowance?.compiler?.componentSize ?? null };
  } catch (error) {
    return { implementationDelivered: true, alphaEligible: false, alphaReady: false, realComponentVerified: false, rawCompilerManifestVerified: false, stagingExecuted: false, productionQualified: false, diagnostics: [error.message] };
  }
}
