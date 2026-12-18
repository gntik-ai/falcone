import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRevisionRouteStore, REVISION_STORAGE_PIN } from '../../revision-route-store.mjs';

// Storage is supplied by #2147 at 4fb314ae351ce79fa53f10f7625e6faee2994dc9.
// Keep its published identity digest unchanged; deploy IDs never deduplicate inputs.
const root = new URL('../../../../', import.meta.url);
for (const path of [
  'docs/contracts/serverless/revision-record/revision-record.v2.schema.json',
  'docs/contracts/serverless/revision-record/fixtures.v2.json',
]) {
  const hash = createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');
  if (hash !== REVISION_STORAGE_PIN.files[path]) throw new Error(`Revision contract pin mismatch: ${path}`);
}
if (REVISION_STORAGE_PIN.commit !== '23b0b5f2cf4495931762fc49c042d7c10df78256') {
  throw new Error('Revision contract commit mismatch');
}

// Internal deploy boundary: callers supply resolved, explicit v2 inputs and verified scope.
// Recording OCI metadata does not authorize or start OCI execution.
export function createRevisions(db) {
  const store = createRevisionRouteStore(db);
  return {
    async deploy(scope, inputs, runtimeManifest) {
      if (Object.hasOwn(inputs, 'revision_id')) {
        throw Object.assign(new Error('Deploy cannot reuse a revision ID'), { code: 'IMMUTABLE_REVISION' });
      }
      const record = JSON.parse(JSON.stringify(inputs));
      for (const field of ['tenant_id', 'workspace_id', 'function_id']) record[field] = scope[field];
      record.revision_id = randomUUID();
      return (await store.insertRevision(record, runtimeManifest)).record;
    },
    async get(scope, revisionId) {
      const row = await store.getRevision(scope, revisionId);
      return row ? JSON.parse(JSON.stringify(row.record)) : null;
    },
    async update() {
      throw Object.assign(new Error('Stored revisions are immutable; deploy a new revision'), { code: 'IMMUTABLE_REVISION' });
    },
  };
}
