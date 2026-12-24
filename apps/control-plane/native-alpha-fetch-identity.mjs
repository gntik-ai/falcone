// Identity fields come only from verified JWT claims, including the singular workspace binding.
export function nativeAlphaFetchIdentity(identity, env = process.env) {
  if (!identity?.isServiceAccount || identity.invalidWorkspaceBinding || !identity.tenantId || !identity.workspaceId
    || (identity.workspaceIds && (identity.workspaceIds.length !== 1 || identity.workspaceIds[0] !== identity.workspaceId))) return false;
  if (env.FUNCTIONS_NATIVE_WORKER_SUBJECT && identity.sub === env.FUNCTIONS_NATIVE_WORKER_SUBJECT) return true;
  return env.FUNCTIONS_NATIVE_ALPHA === 'true' && env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production'
    && env.ALPHA_PROOF_SCOPE === 'falcone-staging' && identity.trustKind === 'platform'
    && identity.clientId === `sa-alpha-proof-fetcher-${identity.workspaceId}`
    && (!identity.workspaceIds || (identity.workspaceIds.length === 1 && identity.workspaceIds[0] === identity.workspaceId));
}
