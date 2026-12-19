import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateRuntimeManifest } from './revision-runtime-manifest.mjs';
import Ajv2020 from 'ajv/dist/2020.js';

export const REVISION_STORAGE_PIN = JSON.parse(readFileSync(new URL('./revision-storage-pin.json', import.meta.url)));
const root = new URL('../../', import.meta.url);
const schemaPath = version => `docs/contracts/serverless/revision-record/revision-record.${version}.schema.json`;
const validators = {};
for (const version of ['v1', 'v2']) {
  const path = schemaPath(version);
  const bytes = readFileSync(new URL(path, root));
  if (createHash('sha256').update(bytes).digest('hex') !== REVISION_STORAGE_PIN.files[path]) {
    throw new Error(`Revision schema pin mismatch: ${path}`);
  }
  validators[version] = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(bytes));
}
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
export function revisionIdentity(record) {
  const fields = ['code_digest', 'profile', 'engine_version', 'wasi_version',
    'interface_version', 'effective_config', 'runtime_mode', 'base', 'function_image_digest'];
  return createHash('sha256').update(canonical(Object.fromEntries(
    fields.filter(field => field in record).map(field => [field, record[field]])
  ))).digest('hex');
}
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const scopeValues = scope => {
  const values = [scope.tenant_id, scope.workspace_id, scope.function_id];
  if (values.some(value => typeof value !== 'string' || !value.length)) fail('INVALID_SCOPE', 'Explicit tenant, workspace and function scope required');
  return values;
};
const where = 'tenant_id=$1 AND workspace_id=$2 AND function_id=$3';

export function validateRevisionRecord(record) {
  if (!validators.v2(record)) fail('INVALID_REVISION', JSON.stringify(validators.v2.errors));
}

// Pass a pool, or a transaction-bound queryable to compose admission writes later.
export function createRevisionRouteStore(db) {
  const store = {
    async insertRevision(record, manifest) {
      return insert(record, 'v2', manifest);
    },
    // Explicit preservation path only. No inference, defaults, upgrade or identity backfill.
    async preserveV1(record) {
      return insert(record, 'v1');
    },
    async getRevision(scope, revisionId) {
      const { rows } = await db.query(`SELECT * FROM function_revisions WHERE ${where} AND revision_id=$4`, [...scopeValues(scope), revisionId]);
      return rows[0] ?? null;
    },
    async getRouteState(scope) {
      const { rows } = await db.query(`SELECT * FROM function_route_generations WHERE ${where} ORDER BY generation DESC LIMIT 1`, scopeValues(scope));
      return rows[0] ? { ...rows[0], generation: Number(rows[0].generation) } : null;
    },
    async listRouteGenerations(scope) {
      const { rows } = await db.query(`SELECT * FROM function_route_generations WHERE ${where} ORDER BY generation`, scopeValues(scope));
      return rows.map(row => ({ ...row, generation: Number(row.generation) }));
    },
    async compareAndSetRoute(scope, { expected_generation, targets, cross_mode_opt_in }) {
      const values = scopeValues(scope);
      targets = targets === undefined ? undefined : JSON.parse(JSON.stringify(targets));
      if (!Number.isSafeInteger(expected_generation) || expected_generation < 0 || expected_generation >= Number.MAX_SAFE_INTEGER) fail('INVALID_GENERATION', 'Expected generation must be a nonnegative safe integer');
      if (typeof cross_mode_opt_in !== 'boolean' || !Array.isArray(targets)) fail('INVALID_ROUTE', 'Explicit targets and cross_mode_opt_in required');
      const current = await store.getRouteState(scope);
      if ((current?.generation ?? 0) !== expected_generation) return null;
      const ids = new Set();
      for (const target of targets) {
        if (!target || Object.keys(target).some(key => !['revision_id', 'weight'].includes(key))
          || typeof target.revision_id !== 'string' || !target.revision_id.length
          || !Number.isInteger(target.weight) || target.weight < 0 || target.weight > 100
          || ids.has(target.revision_id)) fail('INVALID_ROUTE', 'Targets require unique revision_id and integer weight from 0 to 100');
        ids.add(target.revision_id);
      }
      if (targets.length && targets.reduce((sum, target) => sum + target.weight, 0) !== 100) fail('INVALID_ROUTE', 'Target weights must sum to 100');
      const modes = new Set();
      for (const id of new Set([...ids, ...(current?.targets ?? []).map(target => target.revision_id)])) {
        const revision = await store.getRevision(scope, id);
        if (!revision || revision.contract_version !== 'v2') fail('INVALID_REVISION', 'Routes require a scoped v2 revision');
        modes.add(revision.record.runtime_mode);
      }
      if (modes.size > 1 && !cross_mode_opt_in) fail('CROSS_MODE_OPT_IN_REQUIRED', 'Cross-mode route changes require explicit opt-in');
      // Unique(scope, generation) arbitrates both first-write and subsequent races.
      // History is the state: no mutable head can diverge from its generation row.
      const { rows } = await db.query(`INSERT INTO function_route_generations
        (tenant_id,workspace_id,function_id,generation,targets,previous_targets,cross_mode_opt_in)
        SELECT $1,$2,$3,$4::bigint+1,$5::jsonb,$6::jsonb,$7
        WHERE COALESCE((SELECT max(generation) FROM function_route_generations WHERE ${where}),0)=$4
        ON CONFLICT DO NOTHING RETURNING *`,
      [...values, expected_generation, JSON.stringify(targets), JSON.stringify(current?.targets ?? []), cross_mode_opt_in]);
      return rows[0] ? { ...rows[0], generation: Number(rows[0].generation) } : null;
    },
  };
  async function insert(record, version, manifest) {
    // Snapshot input before the first await so caller mutation cannot change validation.
    const snapshot = JSON.parse(JSON.stringify(record));
    const runtimeManifest = manifest === undefined ? undefined : JSON.parse(JSON.stringify(manifest));
    if (runtimeManifest !== undefined) validateRuntimeManifest(snapshot, runtimeManifest);
    if (!validators[version](snapshot)) fail('INVALID_REVISION', JSON.stringify(validators[version].errors));
    const { rows } = await db.query(`INSERT INTO function_revisions
      (tenant_id,workspace_id,function_id,revision_id,contract_version,contract_uri,contract_sha256,producer_commit,identity_digest,record${runtimeManifest === undefined ? '' : ',runtime_manifest'})
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10${runtimeManifest === undefined ? '' : ',$11'}) RETURNING *`,
    [...scopeValues(snapshot), snapshot.revision_id, version,
      `https://falcone.dev/contracts/serverless/revision-record/${version}`,
      REVISION_STORAGE_PIN.files[schemaPath(version)],
      version === 'v2' ? REVISION_STORAGE_PIN.commit : '8f026197c56f253c9af9270ca6b972ad48e61abb',
      version === 'v2' ? revisionIdentity(snapshot) : null, snapshot,
      ...(runtimeManifest === undefined ? [] : [runtimeManifest])]);
    return rows[0];
  }
  return store;
}
