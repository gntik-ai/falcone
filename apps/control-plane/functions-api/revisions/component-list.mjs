import { FUNCTION_LANGUAGES, componentProfiles } from '../../function-builds/languages.mjs';
import { createHash } from 'node:crypto';
import { nativeAlphaFetchIdentity } from '../../native-alpha-fetch-identity.mjs';
import { nativeAlphaAllowList } from '../../native-alpha-allowlist.mjs';
import { sourceBuildEnabled, nativeEligibleSql } from '../../function-builds/mode.mjs';
import { requirePythonAlpha, pythonComponentObjects } from './python-component.mjs';

// One statement snapshots bindings and revisions together, including the last distinct active revision.
export async function listPythonComponents(db, identity, { env = process.env, clock, objects } = {}) {
  if (!nativeAlphaFetchIdentity(identity, env)) throw Object.assign(new Error('ARTIFACT_NOT_FOUND'), { code: 'ARTIFACT_NOT_FOUND' });
  requirePythonAlpha(env, clock);
  const limit = Number(env.FUNCTIONS_NATIVE_POOL_BYTES ?? 512 * 1024 * 1024);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid FUNCTIONS_NATIVE_POOL_BYTES');
  const allowed = await nativeAlphaAllowList(env);
  const eligible = nativeEligibleSql(env, { allowed: '$3', tenantId: 'r.tenant_id', workspaceId: 'r.workspace_id',
    functionId: 'c.function_id', activeRevisionId: 'c.active_revision_id' });
  const { rows } = await db.query(`WITH latest AS (
    SELECT DISTINCT ON (function_id) * FROM function_route_generations
    WHERE tenant_id=$1 AND workspace_id=$2 ORDER BY function_id,generation DESC
  ), heads AS (
    SELECT h.* FROM latest h WHERE EXISTS (
      SELECT 1 FROM function_revisions a WHERE a.tenant_id=h.tenant_id AND a.workspace_id=h.workspace_id
        AND a.function_id=h.function_id AND a.revision_id=h.targets->0->>'revision_id'
        AND a.record->>'runtime_mode'='wasm' AND a.record->>'profile' IN (${componentProfiles(sourceBuildEnabled(env)).map(profile => `'${profile}'`).join(',')})
        AND a.runtime_manifest->'languageProfile'->>'name'=a.record->>'profile'
    )
  ), candidates AS (
    SELECT h.function_id,h.targets->0->>'revision_id' AS revision_id,h.targets->0->>'revision_id' AS active_revision_id,true AS active,h.created_at AS published_at
    FROM heads h WHERE jsonb_array_length(h.targets)=1 AND h.targets->0->>'weight'='100'
    UNION ALL
    SELECT h.function_id,p.targets->0->>'revision_id',h.targets->0->>'revision_id',false,p.created_at FROM heads h
    CROSS JOIN LATERAL (SELECT g.* FROM function_route_generations g
      WHERE g.tenant_id=h.tenant_id AND g.workspace_id=h.workspace_id AND g.function_id=h.function_id
        AND g.generation<h.generation AND g.targets<>h.targets
        AND jsonb_array_length(g.targets)=1 AND g.targets->0->>'weight'='100'
      ORDER BY g.generation DESC LIMIT 1) p
    WHERE jsonb_array_length(h.targets)=1 AND h.targets->0->>'weight'='100'
  ) SELECT r.record,r.runtime_manifest,c.active FROM candidates c
    JOIN function_revisions r ON r.tenant_id=$1 AND r.workspace_id=$2
      AND r.function_id=c.function_id AND r.revision_id=c.revision_id
    JOIN fn_actions f ON f.tenant_id=r.tenant_id AND f.workspace_id=r.workspace_id AND f.resource_id=r.function_id
    WHERE ${eligible} AND (f.runtime ~ '^python([:-]|$)'${sourceBuildEnabled(env) ? ` OR f.runtime = ANY(ARRAY[${FUNCTION_LANGUAGES.filter(item => item.matrixProfile !== 'python').flatMap(item => item.runtimeIds).map(id => `'${id}'`).join(',')}]::text[])` : ''})
    ORDER BY c.published_at DESC,c.active DESC,c.function_id,c.revision_id`,
  [identity.tenantId, identity.workspaceId, allowed]);
  const components = [];
  let total = 0;
  let omitted = 0;
  for (const { record, runtime_manifest: manifest, active } of rows) {
    if (record.runtime_mode !== 'wasm' || !componentProfiles(sourceBuildEnabled(env)).includes(record.profile) || manifest?.languageProfile?.name !== record.profile) continue;
    // Build evidence is immutable and digest-bound by the published runtime manifest.
    objects ??= pythonComponentObjects(env);
    const evidence = Buffer.from(await objects.get(manifest.provenance.ref.replace(/^artifact:\/\//, '')));
    if (`sha256:${createHash('sha256').update(evidence).digest('hex')}` !== manifest.provenance.digest) throw new Error('Invalid component evidence');
    const size = JSON.parse(evidence).componentSize;
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid component size');
    if (total + size > limit) { omitted++; continue; }
    total += size;
    components.push({ action_id: record.function_id, revision_id: record.revision_id, digest: record.artifact_digest, size, active });
  }
  const answer = { components, omitted };
  return { generation: createHash('sha256').update(JSON.stringify(answer)).digest('hex'), ...answer };
}
