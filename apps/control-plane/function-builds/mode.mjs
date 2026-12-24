import { nativeAlphaAllowList } from '../native-alpha-allowlist.mjs';
import { createActiveRevisionBinding } from '../functions-api/revisions/active-binding.mjs';

// Source builds are a non-production beta. The switch counts only together with the native alpha
// and the non-production installation scope; anything else behaves as if it were off.
export function sourceBuildEnabled(env = process.env) {
  return env.FUNCTIONS_SOURCE_BUILD === 'beta'
    && env.FUNCTIONS_NATIVE_ALPHA === 'true'
    && env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production';
}

export function sourceBuildTesters(env = process.env) {
  return String(env.FUNCTIONS_SOURCE_BUILD_TESTERS ?? '').split(',').map(name => name.trim()).filter(Boolean);
}

export function identityUserNames(identity) {
  return [identity?.username, identity?.preferredUsername, identity?.email].filter(name => typeof name === 'string' && name);
}

export function isSourceBuildTester(identity, env = process.env) {
  const testers = sourceBuildTesters(env);
  return identityUserNames(identity).some(name => testers.includes(name));
}

// A Function is eligible for the native engine when the operator listed it, or when (in this mode)
// its active revision came from a succeeded build of this Function. db is any pg client or pool.
export async function nativeEligible(db, env, scope) {
  if ((await nativeAlphaAllowList(env)).includes(scope.resourceId)) return true;
  if (!sourceBuildEnabled(env)) return false;
  const revisionScope = { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.resourceId };
  try {
    const active = await createActiveRevisionBinding(db).read(revisionScope);
    const { rows } = await db.query(`SELECT 1 FROM function_builds
      WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND status='succeeded' AND revision_id=$4 LIMIT 1`,
    [scope.tenantId, scope.workspaceId, scope.resourceId, active.revision_id]);
    return rows.length > 0;
  } catch { return false; }
}
