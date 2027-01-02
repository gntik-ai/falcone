import { nativeAlphaAllowList } from '../native-alpha-allowlist.mjs';
import { createActiveRevisionBinding } from '../functions-api/revisions/active-binding.mjs';

// Source builds are a non-production beta. The switch counts only together with the native alpha
// and the non-production installation scope; anything else behaves as if it were off.
export function sourceBuildEnabled(env = process.env) {
  return env.FUNCTIONS_SOURCE_BUILD === 'beta'
    && env.FUNCTIONS_NATIVE_ALPHA === 'true'
    && env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production';
}

// Preparation needs no source builds: prebuilt components wait for the worker under the native alpha alone.
export function preparationEnabled(env = process.env) {
  return env.FUNCTIONS_NATIVE_ALPHA === 'true' && env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production';
}

export function sourceBuildTesters(env = process.env) {
  const value = String(env.FUNCTIONS_SOURCE_BUILD_TESTERS ?? '').trim();
  if (value.includes('*') && value !== '*') {
    throw new Error('FUNCTIONS_SOURCE_BUILD_TESTERS must be a comma-separated list of names or a single *');
  }
  return value.split(',').map(name => name.trim()).filter(Boolean);
}

export function identityUserNames(identity) {
  return [identity?.username, identity?.preferredUsername, identity?.email].filter(name => typeof name === 'string' && name);
}

export function isSourceBuildTester(identity, env = process.env) {
  const testers = sourceBuildTesters(env);
  return testers.includes('*') || identityUserNames(identity).some(name => testers.includes(name));
}

// The one rule for who may run on the native engine, as SQL: the operator listed the Function, or (in
// this mode) its active revision came from a succeeded build of this Function, or from one being prepared. nativeEligible() and the
// worker's component list both use it. The arguments are SQL expressions of the calling statement, never
// user input; allowed is the parameter bound to the operator's list.
export function nativeEligibleSql(env, { allowed, tenantId, workspaceId, functionId, activeRevisionId }) {
  const listed = `${functionId}=ANY(${allowed}::text[])`;
  if (!sourceBuildEnabled(env)) return listed;
  return `(${listed} OR EXISTS (SELECT 1 FROM function_builds b WHERE b.tenant_id=${tenantId}
    AND b.workspace_id=${workspaceId} AND b.function_id=${functionId} AND b.status IN ('succeeded','preparing') AND NOT b.prebuilt
    AND b.revision_id=${activeRevisionId}))`;
}

// db is any pg client or pool.
export async function nativeEligible(db, env, scope) {
  const allowed = await nativeAlphaAllowList(env);
  // A listed Function needs no database; with source builds off the list is the whole rule.
  if (allowed.includes(scope.resourceId)) return true;
  if (!sourceBuildEnabled(env)) return false;
  const revisionScope = { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.resourceId };
  try {
    const active = await createActiveRevisionBinding(db).read(revisionScope);
    const rule = nativeEligibleSql(env, { allowed: '$1', tenantId: '$2', workspaceId: '$3', functionId: '$4', activeRevisionId: '$5' });
    const { rows } = await db.query(`SELECT 1 WHERE ${rule}`,
      [allowed, scope.tenantId, scope.workspaceId, scope.resourceId, active.revision_id]);
    return rows.length > 0;
  } catch { return false; }
}
