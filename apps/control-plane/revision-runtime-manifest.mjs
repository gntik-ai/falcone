import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

const root = new URL('../../', import.meta.url);
const pin = JSON.parse(readFileSync(new URL('docs/contracts/worker-execution-api.manifest.json', root)));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', value => /^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)));
for (const file of pin.files.filter(file => file.schema_id)) {
  const bytes = readFileSync(new URL(file.path, root));
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Worker schema pin mismatch: ${file.path}`);
  ajv.addSchema(JSON.parse(bytes));
}
const manifestValidator = ajv.getSchema('urn:falcone:contracts:revision-runtime-manifest:1');
const projectionValidator = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:projection');
const refuseRuntime = (code, message) => { throw Object.assign(new Error(message), { code }); };

export function validateRuntimeManifest(record, manifest) {
  if (!manifestValidator(manifest)) refuseRuntime('INVALID_RUNTIME_MANIFEST', JSON.stringify(manifestValidator.errors));
  if (manifest.artifactDigest !== record.artifact_digest) refuseRuntime('RUNTIME_DIGEST_MISMATCH', 'Manifest component digest must equal revision artifact digest');
}

export function validateRuntimeProjection(projection) {
  if (!projectionValidator(projection)) refuseRuntime('INVALID_RUNTIME_PROJECTION', JSON.stringify(projectionValidator.errors));
}

// Only verified scope and an already pinned ID may enter this internal boundary.
export function createRevisionRuntimeReader(db) {
  return async function readRuntime(scope, revisionId) {
    if (![scope?.tenant_id, scope?.workspace_id, scope?.function_id, revisionId].every(value => typeof value === 'string' && value.length)) {
      refuseRuntime('INVALID_SCOPE', 'Explicit verified tenant, workspace, function and pinned revision required');
    }
    const { rows } = await db.query(`SELECT record,runtime_manifest FROM function_revisions
      WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND revision_id=$4`, [scope.tenant_id, scope.workspace_id, scope.function_id, revisionId]);
    if (rows.length !== 1) refuseRuntime('RUNTIME_REVISION_NOT_FOUND', 'No unique revision in verified scope');
    const { record, runtime_manifest: manifest } = rows[0];
    if (!manifest) refuseRuntime('RUNTIME_MANIFEST_MISSING', 'Pinned revision has no runtime manifest');
    validateRuntimeManifest(record, manifest);
    const projection = {
      revision: record.revision_id, runtime_mode: record.runtime_mode === undefined ? 'wasm' : record.runtime_mode,
      artifact_digest: record.artifact_digest, component_digest: manifest.artifactDigest,
      language_profile: manifest.languageProfile, engine_version: manifest.engineVersion,
      wasi_version: manifest.wasiVersion, interface_version: manifest.interfaceVersion,
      imports: manifest.imports, grants: manifest.grants,
      budgets: { fuel: manifest.budgets.fuel, memory_bytes: manifest.budgets.memoryBytes,
        timeout_ms: manifest.budgets.timeoutMs, max_host_calls: manifest.budgets.maxHostCalls },
    };
    if (Object.hasOwn(record, 'base')) {
      const base = record.base;
      if (base?.kind === 'catalog') {
        if (typeof base.id !== 'string' || !/^[^@]+@[^@]+$/.test(base.id) ||
            Object.keys(base).some(key => !['kind', 'id', 'digest'].includes(key))) {
          refuseRuntime('INVALID_RUNTIME_PROJECTION', 'Stored catalog base cannot be mapped');
        }
        const [id, version] = base.id.split('@');
        projection.base = { kind: base.kind, id, version, digest: base.digest };
      } else {
        projection.base = base;
      }
    }
    if (!projectionValidator(projection)) refuseRuntime('INVALID_RUNTIME_PROJECTION', JSON.stringify(projectionValidator.errors));
    const revision = Object.fromEntries(['revision_id', 'tenant_id', 'workspace_id', 'function_id', 'runtime_mode'].map(key => [key, record[key]]));
    revision.runtime_mode = projection.runtime_mode;
    return structuredClone({ revision, manifest, projection });
  };
}
