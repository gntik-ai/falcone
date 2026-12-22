import { ActiveRevisionNotFound, createActiveRevisionBinding } from '../../apps/control-plane/functions-api/revisions/active-binding.mjs';
import { createRevisionRouteStore, validateRevisionRecord } from '../../apps/control-plane/revision-route-store.mjs';
import { createRevisionRuntimeReader } from '../../apps/control-plane/revision-runtime-manifest.mjs';
import { readPythonOwnerImport, sha256 } from '../../apps/control-plane/python-wasm-preflight.mjs';
import { sourceDigest } from './migrate-python-workspace.mjs';

const fail = (code = 'MIGRATION_ADAPTER_REFUSED') => { throw Object.assign(new Error(code), { code }); };
const digest = bytes => `sha256:${sha256(bytes)}`;
const revisionScope = (scope, fn) => ({ tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: fn.resource_id });
const args = (scope, fn) => [scope.tenantId, scope.workspaceId, fn.resource_id];

// URLs are installation-owned. Never follow redirects with operator authorization.
export function migrationEndpoint(value, allowHttp = false) {
  const url = new URL(value);
  if (!(allowHttp ? ['http:', 'https:'] : ['https:']).includes(url.protocol) || url.username || url.password || url.search || url.hash) fail();
  return url;
}
export function createMigrationAdapters({ pool, token, env = process.env, fetchImpl = fetch, objects }) {
  const api = migrationEndpoint(env.FUNCTIONS_MIGRATION_API_URL);
  if (!token || /[\r\n]/.test(token)) fail();
  const components = new Map();
  const request = async (path, method = 'GET', body) => {
    const response = await fetchImpl(new URL(path, api), { method, redirect: 'error', signal: AbortSignal.timeout(120000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) {
      let code;
      try { code = (await response.json()).code; } catch { /* Do not retain response text. */ }
      const allowed = ['STALE_GENERATION', 'FUNCTION_NOT_ALLOWLISTED', 'INSTALLATION_SCOPE_REJECTED', 'FORBIDDEN', 'VERIFIED_SCOPE_REQUIRED'];
      fail(allowed.includes(code) ? code : 'MIGRATION_ADAPTER_REFUSED');
    }
    return response.json();
  };
  const scoped = async (scope, operation) => {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [scope.tenantId, scope.workspaceId]);
      const result = await operation(db);
      await db.query('COMMIT');
      return result;
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
  };
  const busy = async (db, scope, fn) => (await db.query(`SELECT 1 FROM fn_activations
    WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND finished_at IS NULL LIMIT 1`, args(scope, fn))).rows.length > 0;
  const selectionPath = fn => `/v1/platform/functions/${encodeURIComponent(fn.resource_id)}/backend-selection`;
  const active = (db, scope, fn) => createActiveRevisionBinding(db).read(revisionScope(scope, fn));
  return {
    runtimeStatus: () => request('/v1/platform/runtime/knative'),
    list: scope => scoped(scope, async db => (await db.query(`SELECT resource_id,runtime,source_code,entrypoint FROM fn_actions
      WHERE tenant_id=$1 AND workspace_id=$2 ORDER BY resource_id`, [scope.tenantId, scope.workspaceId])).rows),
    selection: async (scope, fn) => {
      const selected = await request(selectionPath(fn));
      if (!['native', 'knative'].includes(selected.backend) || !Number.isSafeInteger(selected.generation)) fail();
      return selected;
    },
    busy: (scope, fn) => scoped(scope, db => busy(db, scope, fn)),
    component: (scope, fn) => scoped(scope, async db => {
      let binding;
      try { binding = await active(db, scope, fn); }
      catch (error) { if (error instanceof ActiveRevisionNotFound) return null; throw error; }
      try {
        const runtime = await createRevisionRuntimeReader(db)(revisionScope(scope, fn), binding.revision_id);
        const stored = await createRevisionRouteStore(db).getRevision(revisionScope(scope, fn), binding.revision_id);
        const r = stored.record;
        validateRevisionRecord(r);
        if (r.revision_id !== binding.revision_id
          || Object.entries(revisionScope(scope, fn)).some(([key, value]) => r[key] !== value)) fail();
        if (r.profile !== 'python' || r.runtime_mode !== 'wasm') return null;
        if (r.code_digest !== sourceDigest(fn.source_code)) return { sourceDigest: r.code_digest };
        if (!objects) {
          const { pythonComponentObjects } = await import('../../apps/control-plane/functions-api/revisions/python-component.mjs');
          objects = pythonComponentObjects(env);
        }
        const manifest = runtime.manifest;
        // The reader returns the immutable stored manifest, not caller metadata.
        const provenance = manifest.provenance;
        const scopePrefix = `artifact://python-alpha/${args(scope, fn).map(value => Buffer.from(value).toString('hex')).join('/')}/`;
        if (!provenance.ref.startsWith(scopePrefix)) fail();
        const evidenceBytes = Buffer.from(await objects.get(provenance.ref.slice('artifact://'.length)));
        if (digest(evidenceBytes) !== provenance.digest) fail();
        const evidence = JSON.parse(evidenceBytes);
        const { allowance, matrix } = readPythonOwnerImport();
        if (manifest.languageProfile.name !== 'python' || manifest.languageProfile.version !== matrix.profiles.python.toolchainVersion
          || manifest.engineVersion !== matrix.profiles.python.wasmtimeVersion || manifest.wasiVersion !== matrix.profiles.python.wasiVersion
          || manifest.interfaceVersion !== '0.2.0' || JSON.stringify([...manifest.imports].sort()) !== JSON.stringify([...allowance.imports].sort())
          || r.base?.digest !== allowance.compiler.image.split('@')[1]
          || (evidence.build?.wrapper?.originalEntryPoint ?? 'handle') !== fn.entrypoint) fail();
        const objectRoot = `python-alpha/${args(scope, fn).map(value => Buffer.from(value).toString('hex')).join('/')}/${r.artifact_digest.replace(':', '-')}`;
        const artifact = Buffer.from(await objects.get(`${objectRoot}/${r.artifact_digest.slice(7)}.wasm`));
        if (digest(artifact) !== r.artifact_digest || artifact.length !== evidence.componentSize
          || evidence.sourceDigest !== r.code_digest || evidence.artifactDigest !== r.artifact_digest
          || !artifact.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) fail();
        const signature = JSON.parse(Buffer.from(await objects.get(`${objectRoot}/${r.artifact_digest.slice(7)}.signature.json`)));
        if (signature.provenance?.revision !== r.revision_id || signature.provenance?.artifact_digest !== r.artifact_digest
          || signature.provenance?.source_digest !== r.code_digest || !signature.key_id || !Array.isArray(signature.signature)) fail();
        components.set(fn.resource_id, binding);
        return { sourceDigest: r.code_digest, build: evidence.build, allowance: evidence.allowance };
      } catch { throw Object.assign(new Error('COMPONENT_EVIDENCE_INVALID'), { code: 'COMPONENT_EVIDENCE_INVALID' }); }
    }),
    ready: async () => {
      try {
        const url = migrationEndpoint(env.NATIVE_WORKER_READINESS_URL, true);
        const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
        return response.status === 200;
      } catch { return false; }
    },
    select: (scope, fn, before, backend) => scoped(scope, async db => {
      // Deployment takes FOR UPDATE on this same row. Keep this lock until the
      // selection API has completed, so source cannot change between check and CAS.
      const current = (await db.query(`SELECT source_code,runtime,entrypoint FROM fn_actions
        WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 FOR SHARE`, args(scope, fn))).rows[0];
      if (!current || current.source_code !== fn.source_code || current.runtime !== fn.runtime || current.entrypoint !== fn.entrypoint) fail('STALE_SOURCE_DIGEST');
      if (await busy(db, scope, fn)) fail('FUNCTION_NOT_IDLE');
      if (backend === 'native') {
        const binding = await active(db, scope, fn);
        const checked = components.get(fn.resource_id);
        if (!checked || checked.revision_id !== binding.revision_id || checked.generation !== binding.generation) fail();
      }
      return request(selectionPath(fn), 'PUT', { backend, targetMode: 'wasm', generation: before.generation });
    }),
    invoke: async (scope, fn, backend, verificationInput = {}) => {
      const response = await request(`/v1/functions/actions/${encodeURIComponent(fn.resource_id)}/invocations`, 'POST', verificationInput);
      const activation = await scoped(scope, async db => (await db.query(`SELECT activation_id,status,backend FROM fn_activations
        WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND activation_id=$4`,
      [...args(scope, fn), response.invocationId])).rows[0]);
      return { activationId: activation?.activation_id ?? null,
        ok: response.status === 'completed' && activation?.status === 'success' && activation.backend === backend };
    },
  };
}
