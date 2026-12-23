import { createHash } from 'node:crypto';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

const hash = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const repository = 'gntik-ai/in-falcone-fn-runtime';
const validDigest = value => /^sha256:[a-f0-9]{64}$/.test(value);
const refuse = code => { throw new Error(code); };

export async function pullAlphaProofComponent(digest, request = fetch) {
  if (!validDigest(digest)) refuse('ALPHA_PROOF_COMPONENT_DIGEST_REQUIRED');
  const tokenResponse = await request(`https://ghcr.io/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${repository}:pull`)}`, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!tokenResponse.ok) refuse('ALPHA_PROOF_COMPONENT_PULL_FAILED');
  const token = await tokenResponse.json();
  const bearer = token.token ?? token.access_token;
  if (typeof bearer !== 'string' || !bearer) refuse('ALPHA_PROOF_COMPONENT_PULL_FAILED');
  const pull = async (path, expected, size, kind) => {
    const response = await request(`https://ghcr.io/v2/${repository}/${path}/${expected}`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/vnd.oci.image.manifest.v1+json' }, redirect: 'follow', signal: AbortSignal.timeout(180000),
    });
    if (!response.ok) refuse('ALPHA_PROOF_COMPONENT_PULL_FAILED');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== expected || (size !== undefined && bytes.length !== size)) refuse(`ALPHA_PROOF_${kind}_DIGEST_MISMATCH`);
    return bytes;
  };
  const manifest = JSON.parse(await pull('manifests', digest, undefined, 'MANIFEST'));
  if (manifest.schemaVersion !== 2 || manifest.artifactType !== 'application/vnd.falcone.python-component.v1'
    || manifest.config?.mediaType !== 'application/vnd.falcone.build-record.v1+json'
    || !Number.isSafeInteger(manifest.config.size) || manifest.config.size < 1
    || !validDigest(manifest.config.digest) || !Array.isArray(manifest.layers) || manifest.layers.length !== 1
    || !Number.isSafeInteger(manifest.layers[0].size) || manifest.layers[0].size < 1
    || manifest.layers[0].mediaType !== 'application/wasm' || !validDigest(manifest.layers[0].digest)) refuse('ALPHA_PROOF_COMPONENT_MANIFEST_INVALID');
  const record = JSON.parse(await pull('blobs', manifest.config.digest, manifest.config.size, 'CONFIG'));
  const layer = manifest.layers[0];
  const bytes = await pull('blobs', layer.digest, layer.size, 'LAYER');
  if (record.artifactId !== layer.digest) refuse('ALPHA_PROOF_COMPONENT_RECORD_MISMATCH');
  return { record, bytes, manifestDigest: digest, configDigest: manifest.config.digest };
}

export function deriveAlphaProofBuild(record, bytes) {
  const { matrix, allowance, provenance } = readPythonOwnerImport();
  const profile = matrix.profiles.python;
  if (record.artifactId !== hash(bytes) || !validDigest(record.sourceDigest)
    || record.compiler?.image !== allowance.compiler.image || record.compiler?.version !== allowance.componentizePy
    || record.compiler?.cpython !== allowance.cpython) refuse('ALPHA_PROOF_COMPONENT_RECORD_MISMATCH');
  if (!validDigest(record.inputs?.['component/app.py'])) refuse('ALPHA_PROOF_COMPONENT_RECORD_MISMATCH');
  return { profile: profile.id, compilerImage: record.compiler.image, componentizePy: record.compiler.version,
    cpython: record.compiler.cpython, recipeCommit: allowance.compiler.recipeCommit, ownerCommit: provenance.commit,
    wasmtimeVersion: profile.wasmtimeVersion, entryPoint: allowance.entryPoint,
    wrapper: { originalEntryPoint: 'handle', digest: record.inputs['component/app.py'] } };
}

// Administrator decision, 21 December 2026: json-transform only. Owner evidence:
// worker/tests/profile_python_runtime.rs, worker/qualification/python/README.md
// (revision 5), and docs/contracts/worker-execution-api/execution-api-v1.md.
const jsonTransformPolicy = {
  budgets: { fuel: 100000000, timeoutMs: 120000, memoryBytes: 268435456, maxHostCalls: 1 },
  grants: [
    { family: 'storage', interface: 'falcone:host/storage@0.2.0', scope: { prefixes: ['alpha-proofs/json-transform'] } },
    { family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: ['json-transform.invalid'] } },
    { family: 'event', interface: 'falcone:host/events@0.2.0', scope: { topics: ['alpha-json-transform'] } },
    { family: 'workflow', interface: 'falcone:host/workflows@0.2.0', scope: { targets: ['alpha-json-transform'] } },
  ], effectiveConfiguration: {},
};

export function deriveAlphaProofComponent(record, bytes, { manifestDigest, configDigest } = {}) {
  const build = deriveAlphaProofBuild(record, bytes);
  if (!validDigest(manifestDigest) || !validDigest(configDigest)) refuse('ALPHA_PROOF_COMPONENT_RECORD_MISMATCH');
  const { matrix, allowance } = readPythonOwnerImport();
  const profile = matrix.profiles.python;
  const ref = `oci://ghcr.io/${repository}@${manifestDigest}`;
  return { runtimeMode: 'wasm', profile: 'python', componentBase64: bytes.toString('base64'),
    artifactDigest: record.artifactId, sourceDigest: record.sourceDigest, build,
    manifest: { manifestVersion: '1', artifactDigest: record.artifactId,
      languageProfile: { name: 'python', version: profile.toolchainVersion },
      engineVersion: profile.wasmtimeVersion, wasiVersion: profile.wasiVersion,
      interfaceVersion: '0.2.0', imports: [...allowance.imports], ...structuredClone(jsonTransformPolicy),
      provenance: { ref, digest: manifestDigest }, sbom: { ref: `${ref}#config`, digest: configDigest } } };
}
