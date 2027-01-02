import { functionAllowanceDateAccepted } from '../../function-allowance-date.mjs';
import { componentProfiles, languageForBuild, languageForRuntime, languageProvenance, previousLanguageProvenance, helperImports, maxHostCalls, fuelBudget, strayHelperImport, componentLimit } from '../../function-builds/languages.mjs';
import { nativeAlphaFetchIdentity } from '../../native-alpha-fetch-identity.mjs';
import { nativeAlphaAllowList } from '../../native-alpha-allowlist.mjs';
import { sourceBuildEnabled } from '../../function-builds/mode.mjs';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { readPythonOwnerImport, preflightPythonAlpha } from '../../python-wasm-preflight.mjs';
import { createRevisionRouteStore, validateRevisionRecord } from '../../revision-route-store.mjs';
import { createRevisionRuntimeReader, validateRuntimeManifest } from '../../revision-runtime-manifest.mjs';
import { putObject, getObject } from '../../storage-handlers.mjs';
import { createActiveRevisionBinding } from './active-binding.mjs';
import { secretNamesOfGrants } from '../../function-secret-refs.mjs';

const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const owner = readPythonOwnerImport();
const profile = owner.matrix.profiles.python;
const allowance = owner.allowance;
// The owner measured a real Python component; allow growth up to the next MiB.
export const PYTHON_COMPONENT_LIMIT = componentLimit('python');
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

const artifactKey = (scope, hash) => `${objectKey(scope, hash)}/${hash.slice(7)}.wasm`;
const signatureKey = (scope, hash) => artifactKey(scope, hash).replace(/\.wasm$/, '.signature.json');
const revisionSignatureKey = (scope, record) => `${objectKey(scope, record.artifact_digest)}/${record.revision_id}.signature.json`;

async function operatorSigner(env, readSigningKey) {
  const path = env.FUNCTIONS_NATIVE_SIGNING_KEY_PATH;
  if (!path) refuse('SIGNING_KEY_INVALID', 'FUNCTIONS_NATIVE_SIGNING_KEY_PATH is required');
  const keyId = env.FUNCTIONS_NATIVE_SIGNING_KEY_ID;
  if (typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(keyId)) refuse('SIGNING_KEY_INVALID', 'FUNCTIONS_NATIVE_SIGNING_KEY_ID is invalid');
  const builder = env.FUNCTIONS_NATIVE_SIGNING_BUILDER;
  if (typeof builder !== 'string' || !builder.trim()) refuse('SIGNING_KEY_INVALID', 'FUNCTIONS_NATIVE_SIGNING_BUILDER is invalid');
  let key;
  try {
    key = createPrivateKey(await readSigningKey(path));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error();
  } catch {
    refuse('SIGNING_KEY_INVALID', 'FUNCTIONS_NATIVE_SIGNING_KEY_PATH must name a readable Ed25519 private key in PEM format');
  }
  return record => {
    const provenance = { version: 1, revision: record.revision_id, artifact_digest: record.artifact_digest,
      source_digest: record.code_digest, builder };
    const message = Buffer.concat([Buffer.from('falcone.function-artifact.v1\0'), Buffer.from(JSON.stringify(provenance))]);
    const bytes = Buffer.from(JSON.stringify({ key_id: keyId, provenance, signature: [...sign(null, message, key)] }));
    if (bytes.length > 16384) refuse('SIGNING_KEY_INVALID', 'FUNCTIONS_NATIVE_SIGNING_BUILDER exceeds the worker signature file limit');
    return bytes;
  };
}

async function ensureSignature(objects, scope, record, signed, key = signatureKey(scope, record.artifact_digest)) {
  try { await objects.get(key); return; }
  catch (error) {
    if (error.code !== 'NoSuchKey' && error.status !== 404 && error.statusCode !== 404) throw error;
  }
  await objects.put(key, signed);
}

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
export async function deployPythonComponent(db, scope, input, { env = process.env, clock, objects, readSigningKey = readFile, allowSourceBuild = false, expectedLanguage, bind = true } = {}) {
  const language = languageForBuild(expectedLanguage ?? 'python');
  if (!language) refuse('WRONG_PROFILE');
  const policy = language.componentPolicy;
  if (!['python', 'javascript', 'toolchain'].includes(policy.checkVariant)) refuse('WRONG_PROFILE');
  // Every language except Python is admitted by its own toolchain compiler record.
  const isToolchain = policy.checkVariant !== 'python';
  const profileName = language.matrixProfile;
  const profile = language.profile;
  // Prebuilt Python evidence stays bound to its original owner contract.
  let allowance = !isToolchain && !allowSourceBuild ? owner.allowance : language.allowance;
  let provenance = isToolchain || allowSourceBuild ? languageProvenance : owner.provenance;
  const limit = componentLimit(profileName);
  if (isToolchain) {
    const date = clock ? clock() : new Date();
    if (!allowSourceBuild || !sourceBuildEnabled(env) || allowance.readiness !== 'pinned'
      || !functionAllowanceDateAccepted(date, allowance)) refuse(policy.refusalCode);
  } else requirePythonAlpha(env, clock);
  const args = scopeArgs(scope);
  // A source build is the one caller that needs no allow-list entry: the control plane produced the
  // component from the Function's own source. Every other check below stays the same.
  if (!(allowSourceBuild && sourceBuildEnabled(env)) && !(await nativeAlphaAllowList(env)).includes(scope.function_id)) refuse('FUNCTION_NOT_ALLOWLISTED');
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('INVALID_COMPONENT_REQUEST');
  const payload = structuredClone(input);
  const { build, manifest } = payload;
  if (payload.runtimeMode !== 'wasm' || payload.profile !== profileName || build?.profile !== profile.id
    || manifest?.languageProfile?.name !== profileName || manifest.languageProfile.version !== profile.toolchainVersion) refuse('WRONG_PROFILE');
  if (isToolchain) {
    if (!isDeepStrictEqual(build.compiler, allowance.compiler)) {
      if (!allowSourceBuild || !isDeepStrictEqual(build.compiler, language.previousAllowance.compiler)) refuse('COMPILER_DIGEST_MISMATCH');
      allowance = language.previousAllowance;
      provenance = previousLanguageProvenance;
    }
    if (Object.entries(policy.buildClaims).some(([claim, value]) => build[claim] !== value)
      || build.wasmtimeVersion !== profile.wasmtimeVersion || build.wasmTools !== policy.wasmToolsVersion) refuse('TOOLCHAIN_MISMATCH');
  } else {
    if (build.compilerImage !== allowance.compiler.image) refuse('COMPILER_DIGEST_MISMATCH');
    if (build.componentizePy !== allowance.componentizePy || build.cpython !== allowance.cpython
    || build.wasmtimeVersion !== profile.wasmtimeVersion) refuse('TOOLCHAIN_MISMATCH');
  }
  // Python's compiler image is unchanged; select one revision by its complete import list.
  if (!isToolchain && allowSourceBuild && Array.isArray(manifest.imports) && !helperImports(allowance, manifest.imports)
    && !isDeepStrictEqual([...manifest.imports].sort(), [...allowance.imports].sort())) {
    allowance = language.previousAllowance;
    provenance = previousLanguageProvenance;
  }
  if (build.entryPoint !== allowance.entryPoint) refuse('ENTRY_POINT_MISMATCH');
  if ((isToolchain && build.wrapper === null) || (build.wrapper !== null && (!build.wrapper || typeof build.wrapper.originalEntryPoint !== 'string'
    || !(isToolchain ? /^[A-Za-z_$][A-Za-z0-9_$]*$/ : /^[A-Za-z_]\w*$/).test(build.wrapper.originalEntryPoint) || !/^sha256:[a-f0-9]{64}$/.test(build.wrapper.digest)))) refuse('INVALID_WRAPPER_EVIDENCE');
  // Exact-import profiles carry the whole allowance; subset profiles list what they use, never more.
  const imports = manifest.imports;
  const helpers = allowSourceBuild ? helperImports(allowance, imports) : null;
  if (!helpers && (!Array.isArray(imports) || (isToolchain && !policy.exactImports
    ? new Set(imports).size !== imports.length || imports.some(name => !allowance.imports.includes(name))
    : !isDeepStrictEqual([...imports].sort(), [...allowance.imports].sort())))) refuse('UNSUPPORTED_IMPORTS');
  if (isToolchain && strayHelperImport(language, allowance, imports)) refuse('UNSUPPORTED_IMPORTS');
  if (allowSourceBuild && manifest.budgets?.maxHostCalls > maxHostCalls(language, helpers)) refuse('HOST_CALL_BUDGET_EXCEEDED');
  if (allowSourceBuild && policy.helperFuel && manifest.budgets?.fuel > fuelBudget(language, helpers)) refuse('FUEL_BUDGET_EXCEEDED');
  // Only the control plane, from the names of a version it checked, may grant a workspace secret.
  if (!allowSourceBuild && secretNamesOfGrants(manifest.grants).length) refuse('SECRET_GRANT_NOT_ALLOWED');
  if (manifest.engineVersion !== profile.wasmtimeVersion || manifest.wasiVersion !== profile.wasiVersion
    || manifest.interfaceVersion !== '0.2.0') refuse('TOOLCHAIN_MISMATCH');
  // HTTP may have no destination grants; the other required families retain their existing policy.
  for (const [family, name] of [['storage', 'storage'], ['event', 'events'], ['workflow', 'workflows']]) {
    if (!helpers && !manifest.grants?.some(grant => grant.family === family && grant.interface === `falcone:host/${name}@0.2.0`)) refuse('HOST_GRANT_REQUIRED', `Nonempty ${family} grant required`);
  }
  if (typeof payload.componentBase64 !== 'string') refuse('COMPONENT_BYTES_MISSING');
  if (payload.componentBase64.length > Math.ceil(limit / 3) * 4) refuse('COMPONENT_TOO_LARGE', `Component limit is ${limit} bytes`);
  const bytes = Buffer.from(payload.componentBase64, 'base64');
  if (bytes.length > limit) refuse('COMPONENT_TOO_LARGE', `Component limit is ${limit} bytes`);
  if (!bytes.length || bytes.toString('base64') !== payload.componentBase64) refuse('INVALID_COMPONENT_ENCODING');
  if (digest(bytes) !== payload.artifactDigest) refuse('COMPONENT_DIGEST_MISMATCH');
  if (!bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) refuse('INVALID_COMPONENT');
  validateRuntimeManifest({ artifact_digest: payload.artifactDigest }, manifest);
  const signer = await operatorSigner(env, readSigningKey);
  const { rows } = await db.query(`SELECT source_code,runtime,entrypoint FROM fn_actions
    WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 FOR UPDATE`, args);
  const fn = rows[0];
  if (!fn) refuse('ACTION_NOT_FOUND');
  if (isToolchain ? languageForRuntime(fn.runtime)?.builderLanguage !== language.builderLanguage : !/^python(?:[:\-]|$)/.test(fn.runtime ?? '')) refuse(isToolchain ? 'WRONG_PROFILE' : 'FUNCTION_NOT_PYTHON');
  if (digest(Buffer.from(fn.source_code, 'utf8')) !== payload.sourceDigest) refuse('STALE_SOURCE_DIGEST');
  if ((build.wrapper?.originalEntryPoint ?? 'handle') !== fn.entrypoint) refuse('ENTRY_POINT_MISMATCH');
  const evidence = { build, producerProvenance: manifest.provenance, sourceDigest: payload.sourceDigest, artifactDigest: payload.artifactDigest,
    componentSize: bytes.length, allowance: { ...allowance, sourceCommit: provenance.commit,
      importedDigests: provenance.files }, productionQualified: false, securityQualified: false };
  const evidenceBytes = json(evidence);
  const evidenceDigest = digest(evidenceBytes);
  const evidenceKey = objectKey(scope, evidenceDigest);
  // Producer provenance is retained inside build evidence; this reference binds the revision to it.
  const runtimeManifest = { ...manifest, provenance: { ref: `artifact://${evidenceKey}`, digest: evidenceDigest } };
  const record = { ...scope, revision_id: 'pending', runtime_mode: 'wasm', profile: profileName,
    code_digest: payload.sourceDigest, artifact_digest: payload.artifactDigest,
    engine_version: manifest.engineVersion, wasi_version: manifest.wasiVersion, interface_version: manifest.interfaceVersion,
    effective_config: manifest.effectiveConfiguration,
    base: { kind: 'catalog', id: `${profile.id}@${language.catalogVersion ?? profile.toolchainVersion}`, digest: isToolchain ? allowance.compiler.digest : allowance.compiler.image.split('@')[1] },
    sbom_ref: manifest.sbom.ref, provenance_ref: runtimeManifest.provenance.ref };
  // Separate alpha identity includes artifact + source, without changing #2147's frozen identity algorithm.
  const identity = digest(json({ record, runtimeManifest })).slice(7);
  record.revision_id = `${profileName}-${identity}`;
  validateRevisionRecord(record);
  validateRuntimeManifest(record, runtimeManifest);
  // Validate the actual reader mapping before any object or revision write.
  const projected = await createRevisionRuntimeReader({ query: async () => ({ rows: [{ record, runtime_manifest: runtimeManifest }] }) })(scope, record.revision_id);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [record.revision_id]);
  const store = createRevisionRouteStore(db);
  const existing = await store.getRevision(scope, record.revision_id);
  const signed = signer(record);
  objects ??= pythonComponentObjects(env);
  if (existing) {
    if (!isDeepStrictEqual(existing.record, record) || !isDeepStrictEqual(existing.runtime_manifest, runtimeManifest)) refuse('IMMUTABLE_REVISION');
    // Keep #2167's original artifact key readable and copy it beside the signature on redeploy.
    let artifact;
    try { artifact = await verifiedObject(objects, artifactKey(scope, payload.artifactDigest), payload.artifactDigest); }
    catch (error) {
      if (error.code !== 'NoSuchKey' && error.status !== 404 && error.statusCode !== 404) throw error;
      artifact = await verifiedObject(objects, objectKey(scope, payload.artifactDigest), payload.artifactDigest);
      await objects.put(artifactKey(scope, payload.artifactDigest), artifact);
    }
    await ensureSignature(objects, scope, record, signed, revisionSignatureKey(scope, record));
    await ensureSignature(objects, scope, record, signed);
    return createRevisionRuntimeReader(db)(scope, record.revision_id);
  }
  await objects.put(artifactKey(scope, payload.artifactDigest), bytes);
  await objects.put(signatureKey(scope, record.artifact_digest), signed);
  await objects.put(revisionSignatureKey(scope, record), signed);
  await objects.put(evidenceKey, evidenceBytes);
  await store.insertRevision(record, runtimeManifest);
  // The scoped function row lock serializes deploys; both writes use the caller's transaction.
  // A source build moves the route itself, once the new version can answer (function-builds/preparer.mjs).
  if (bind) {
    const current = await store.getRouteState(scope);
    await createActiveRevisionBinding(db).record(scope, record.revision_id, {
      expected_generation: current?.generation ?? 0,
    });
  }
  return projected;
}

async function verifiedObject(objects, key, expected, limit = PYTHON_COMPONENT_LIMIT) {
  const bytes = Buffer.from(await objects.get(key));
  if (bytes.length > limit) refuse('COMPONENT_TOO_LARGE', `Component limit is ${limit} bytes`);
  if (digest(bytes) !== expected) refuse('COMPONENT_DIGEST_MISMATCH');
  return bytes;
}

// identity is supplied only by the server's JWT verifier. The configured subject is installation-owned.
export async function fetchPythonComponent(db, identity, scope, artifactDigest, { env = process.env, clock, objects } = {}) {
  requirePythonAlpha(env, clock);
  if (!nativeAlphaFetchIdentity(identity, env)
    || identity.tenantId !== scope?.tenant_id || identity.workspaceId !== scope?.workspace_id) refuse('ARTIFACT_NOT_FOUND');
  const signature = artifactDigest?.endsWith('.signature.json');
  if (signature) artifactDigest = artifactDigest.slice(0, -15);
  if (!/^sha256:[a-f0-9]{64}$/.test(artifactDigest)) refuse('ARTIFACT_NOT_FOUND');
  const { rows } = await db.query(`SELECT record,runtime_manifest FROM function_revisions
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND record->>'artifact_digest'=$4`, [...scopeArgs(scope), artifactDigest]);
  const matches = rows.filter(row => row.record.runtime_mode === 'wasm' && componentProfiles(sourceBuildEnabled(env)).includes(row.record.profile)
    && row.runtime_manifest?.languageProfile?.name === row.record.profile);
  const fetchLimit = componentLimit(matches[0]?.record.profile);
  if (!matches.length) refuse('ARTIFACT_NOT_FOUND');
  for (const row of matches) validateRuntimeManifest(row.record, row.runtime_manifest);
  objects ??= pythonComponentObjects(env);
  if (signature) {
    const active = matches.length > 1 ? await createActiveRevisionBinding(db).read(scope) : null;
    const selected = matches.find(row => row.record.revision_id === active?.revision_id) ?? matches[0];
    try { return Buffer.from(await objects.get(revisionSignatureKey(scope, selected.record))); }
    catch (error) {
      if (error.code !== 'NoSuchKey' && error.status !== 404 && error.statusCode !== 404) throw error;
      const bytes = Buffer.from(await objects.get(signatureKey(scope, artifactDigest)));
      if (JSON.parse(bytes).provenance?.revision !== selected.record.revision_id) refuse('ARTIFACT_NOT_FOUND');
      return bytes;
    }
  }
  try { return await verifiedObject(objects, artifactKey(scope, artifactDigest), artifactDigest, fetchLimit); }
  catch (error) {
    if (error.code !== 'NoSuchKey' && error.status !== 404 && error.statusCode !== 404) throw error;
    return verifiedObject(objects, objectKey(scope, artifactDigest), artifactDigest, fetchLimit);
  }
}
