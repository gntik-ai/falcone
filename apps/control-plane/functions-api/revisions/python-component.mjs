import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readPythonOwnerImport, preflightPythonAlpha } from '../../python-wasm-preflight.mjs';
import { createRevisionRouteStore, validateRevisionRecord } from '../../revision-route-store.mjs';
import { createRevisionRuntimeReader, validateRuntimeManifest } from '../../revision-runtime-manifest.mjs';
import { putObject, getObject } from '../../storage-handlers.mjs';
import { createActiveRevisionBinding } from './active-binding.mjs';

const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const owner = readPythonOwnerImport();
const profile = owner.matrix.profiles.python;
const allowance = owner.allowance;
// The owner measured a real Python component; allow growth up to the next MiB.
export const PYTHON_COMPONENT_LIMIT = Math.ceil(allowance.compiler.componentSize / 1048576) * 1048576;
export const PYTHON_DEPLOY_BODY_LIMIT = Math.ceil(PYTHON_COMPONENT_LIMIT / 3) * 4 + 1048576;
const refuse = (code, message = code) => { throw Object.assign(new Error(message), { code }); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const json = value => Buffer.from(JSON.stringify(canonical(value)));
const scopeArgs = scope => {
  const values = [scope?.tenant_id, scope?.workspace_id, scope?.function_id];
  if (!values.every(value => typeof value === 'string' && value.length)) refuse('INVALID_SCOPE');
  return values;
};
const objectKey = (scope, hash) => `python-alpha/${scopeArgs(scope).map(value => Buffer.from(value).toString('hex')).join('/')}/${hash.replace(':', '-')}`;

// Private operator-provisioned bucket, never a tenant-managed bucket or a presigned URL.
export function pythonComponentObjects(env = process.env) {
  if (!env.FUNCTIONS_NATIVE_ARTIFACT_BUCKET) refuse('ARTIFACT_BUCKET_REQUIRED');
  return {
    put: (key, bytes) => putObject(env.FUNCTIONS_NATIVE_ARTIFACT_BUCKET, key, bytes),
    get: async key => (await getObject(env.FUNCTIONS_NATIVE_ARTIFACT_BUCKET, key)).bytes,
  };
}

export function requirePythonAlpha(env = process.env, clock = () => new Date()) {
  const result = preflightPythonAlpha({ installationScope: env.FUNCTIONS_INSTALLATION_SCOPE,
    alphaEnabled: env.FUNCTIONS_NATIVE_ALPHA === 'true', clock,
    request: { profile: profile.id, version: profile.toolchainVersion, wasmtimeVersion: profile.wasmtimeVersion,
      compilerImage: allowance.compiler.image, componentDigest: allowance.compiler.componentDigest,
      componentSize: allowance.compiler.componentSize, imports: allowance.imports, entryPoint: allowance.entryPoint } });
  if (!result.alphaEligible) refuse('PYTHON_ALPHA_REFUSED', result.diagnostics.join(', '));
}

// db must be a transaction-bound client. The caller owns commit/rollback.
// Scope comes from function authorization, never from component metadata.
export async function deployPythonComponent(db, scope, input, { env = process.env, clock, objects } = {}) {
  requirePythonAlpha(env, clock);
  const args = scopeArgs(scope);
  if (!String(env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST ?? '').split(',').map(id => id.trim()).includes(scope.function_id)) refuse('FUNCTION_NOT_ALLOWLISTED');
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('INVALID_COMPONENT_REQUEST');
  const payload = structuredClone(input);
  const { build, manifest } = payload;
  if (payload.runtimeMode !== 'wasm' || payload.profile !== 'python' || build?.profile !== profile.id
    || manifest?.languageProfile?.name !== 'python' || manifest.languageProfile.version !== profile.toolchainVersion) refuse('WRONG_PROFILE');
  if (build.compilerImage !== allowance.compiler.image) refuse('COMPILER_DIGEST_MISMATCH');
  if (build.componentizePy !== allowance.componentizePy || build.cpython !== allowance.cpython
    || build.wasmtimeVersion !== profile.wasmtimeVersion) refuse('TOOLCHAIN_MISMATCH');
  if (build.entryPoint !== allowance.entryPoint) refuse('ENTRY_POINT_MISMATCH');
  if (build.wrapper !== null && (!build.wrapper || typeof build.wrapper.originalEntryPoint !== 'string'
    || !/^[A-Za-z_]\w*$/.test(build.wrapper.originalEntryPoint) || !/^sha256:[a-f0-9]{64}$/.test(build.wrapper.digest))) refuse('INVALID_WRAPPER_EVIDENCE');
  if (!Array.isArray(manifest.imports) || !isDeepStrictEqual([...manifest.imports].sort(), [...allowance.imports].sort())) refuse('UNSUPPORTED_IMPORTS');
  if (manifest.engineVersion !== profile.wasmtimeVersion || manifest.wasiVersion !== profile.wasiVersion
    || manifest.interfaceVersion !== '0.2.0') refuse('TOOLCHAIN_MISMATCH');
  // Four grant families exist in the pinned schema; the other host interfaces need none.
  for (const [family, name] of [['storage', 'storage'], ['http', 'http'], ['event', 'events'], ['workflow', 'workflows']]) {
    if (!manifest.grants?.some(grant => grant.family === family && grant.interface === `falcone:host/${name}@0.2.0`)) refuse('HOST_GRANT_REQUIRED', `Nonempty ${family} grant required`);
  }
  if (typeof payload.componentBase64 !== 'string') refuse('COMPONENT_BYTES_MISSING');
  if (payload.componentBase64.length > Math.ceil(PYTHON_COMPONENT_LIMIT / 3) * 4) refuse('COMPONENT_TOO_LARGE', `Component limit is ${PYTHON_COMPONENT_LIMIT} bytes`);
  const bytes = Buffer.from(payload.componentBase64, 'base64');
  if (bytes.length > PYTHON_COMPONENT_LIMIT) refuse('COMPONENT_TOO_LARGE', `Component limit is ${PYTHON_COMPONENT_LIMIT} bytes`);
  if (!bytes.length || bytes.toString('base64') !== payload.componentBase64) refuse('INVALID_COMPONENT_ENCODING');
  if (digest(bytes) !== payload.artifactDigest) refuse('COMPONENT_DIGEST_MISMATCH');
  if (!bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) refuse('INVALID_COMPONENT');
  validateRuntimeManifest({ artifact_digest: payload.artifactDigest }, manifest);
  const { rows } = await db.query(`SELECT source_code,runtime,entrypoint FROM fn_actions
    WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 FOR UPDATE`, args);
  const fn = rows[0];
  if (!fn) refuse('ACTION_NOT_FOUND');
  if (!/^python(?:[:\-]|$)/.test(fn.runtime ?? '')) refuse('FUNCTION_NOT_PYTHON');
  if (digest(Buffer.from(fn.source_code, 'utf8')) !== payload.sourceDigest) refuse('STALE_SOURCE_DIGEST');
  if ((build.wrapper?.originalEntryPoint ?? 'handle') !== fn.entrypoint) refuse('ENTRY_POINT_MISMATCH');
  const evidence = { build, producerProvenance: manifest.provenance, sourceDigest: payload.sourceDigest, artifactDigest: payload.artifactDigest,
    componentSize: bytes.length, allowance: { ...allowance, sourceCommit: owner.provenance.commit,
      importedDigests: owner.provenance.files }, productionQualified: false, securityQualified: false };
  const evidenceBytes = json(evidence);
  const evidenceDigest = digest(evidenceBytes);
  const evidenceKey = objectKey(scope, evidenceDigest);
  // Producer provenance is retained inside build evidence; this reference binds the revision to it.
  const runtimeManifest = { ...manifest, provenance: { ref: `artifact://${evidenceKey}`, digest: evidenceDigest } };
  const record = { ...scope, revision_id: 'pending', runtime_mode: 'wasm', profile: 'python',
    code_digest: payload.sourceDigest, artifact_digest: payload.artifactDigest,
    engine_version: manifest.engineVersion, wasi_version: manifest.wasiVersion, interface_version: manifest.interfaceVersion,
    effective_config: manifest.effectiveConfiguration,
    base: { kind: 'catalog', id: `${profile.id}@${profile.toolchainVersion}`, digest: allowance.compiler.image.split('@')[1] },
    sbom_ref: manifest.sbom.ref, provenance_ref: runtimeManifest.provenance.ref };
  // Separate alpha identity includes artifact + source, without changing #2147's frozen identity algorithm.
  const identity = digest(json({ record, runtimeManifest })).slice(7);
  record.revision_id = `python-${identity}`;
  validateRevisionRecord(record);
  validateRuntimeManifest(record, runtimeManifest);
  // Validate the actual reader mapping before any object or revision write.
  const projected = await createRevisionRuntimeReader({ query: async () => ({ rows: [{ record, runtime_manifest: runtimeManifest }] }) })(scope, record.revision_id);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [record.revision_id]);
  const store = createRevisionRouteStore(db);
  const existing = await store.getRevision(scope, record.revision_id);
  objects ??= pythonComponentObjects(env);
  if (existing) {
    if (!isDeepStrictEqual(existing.record, record) || !isDeepStrictEqual(existing.runtime_manifest, runtimeManifest)) refuse('IMMUTABLE_REVISION');
    await verifiedObject(objects, objectKey(scope, payload.artifactDigest), payload.artifactDigest);
    return createRevisionRuntimeReader(db)(scope, record.revision_id);
  }
  await objects.put(objectKey(scope, payload.artifactDigest), bytes);
  await objects.put(evidenceKey, evidenceBytes);
  await store.insertRevision(record, runtimeManifest);
  // The scoped function row lock serializes deploys; both writes use the caller's transaction.
  const current = await store.getRouteState(scope);
  await createActiveRevisionBinding(db).record(scope, record.revision_id, {
    expected_generation: current?.generation ?? 0,
  });
  return projected;
}

async function verifiedObject(objects, key, expected) {
  const bytes = Buffer.from(await objects.get(key));
  if (bytes.length > PYTHON_COMPONENT_LIMIT) refuse('COMPONENT_TOO_LARGE', `Component limit is ${PYTHON_COMPONENT_LIMIT} bytes`);
  if (digest(bytes) !== expected) refuse('COMPONENT_DIGEST_MISMATCH');
  return bytes;
}

// identity is supplied only by the server's JWT verifier. The configured subject is installation-owned.
export async function fetchPythonComponent(db, identity, scope, artifactDigest, { env = process.env, clock, objects } = {}) {
  requirePythonAlpha(env, clock);
  if (!identity?.isServiceAccount || identity.invalidWorkspaceBinding || !env.FUNCTIONS_NATIVE_WORKER_SUBJECT || identity.sub !== env.FUNCTIONS_NATIVE_WORKER_SUBJECT
    || identity.tenantId !== scope?.tenant_id || identity.workspaceId !== scope?.workspace_id) refuse('ARTIFACT_NOT_FOUND');
  if (!/^sha256:[a-f0-9]{64}$/.test(artifactDigest)) refuse('ARTIFACT_NOT_FOUND');
  const { rows } = await db.query(`SELECT record,runtime_manifest FROM function_revisions
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND record->>'artifact_digest'=$4`, [...scopeArgs(scope), artifactDigest]);
  const matches = rows.filter(row => row.record.runtime_mode === 'wasm' && row.record.profile === 'python'
    && row.runtime_manifest?.languageProfile?.name === 'python');
  if (!matches.length) refuse('ARTIFACT_NOT_FOUND');
  for (const row of matches) validateRuntimeManifest(row.record, row.runtime_manifest);
  return verifiedObject(objects ?? pythonComponentObjects(env), objectKey(scope, artifactDigest), artifactDigest);
}
