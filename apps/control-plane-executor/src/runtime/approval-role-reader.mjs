export function createApprovalRoleReader({ upstream = process.env.CONTROL_PLANE_UPSTREAM, fetchImpl = fetch } = {}) {
  return async (_identity, authorization) => {
    if (!upstream || !authorization) throw new Error('Approval identity upstream unavailable');
    const response = await fetchImpl(new URL('/internal/approval-roles', upstream), {
      headers: { authorization }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Object.assign(new Error('Approval identity lookup failed'), { statusCode: response.status });
    const body = await response.json();
    return body.roles;
  };
}

// Asks whether the caller may decide a step because none of its named users exists any more (#2535).
// An active API key of the workspace is an approver that exists, and only the executor knows it.
export function createApprovalOverrideReader({ upstream = process.env.CONTROL_PLANE_UPSTREAM, fetchImpl = fetch, apiKeyStore } = {}) {
  return async (identity, authorization, users) => {
    if (!upstream) throw new Error('Approval identity upstream unavailable');
    if (apiKeyStore) {
      const keys = await apiKeyStore.listKeys(identity.workspaceId);
      if (keys.some(key => key.status === 'active' && users.includes(key.id))) return false;
    }
    const response = await fetchImpl(new URL('/internal/approval-orphaned', upstream), {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: identity.workspaceId, users }),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Object.assign(new Error('Approval identity lookup failed'), { statusCode: response.status });
    return (await response.json()).eligible === true;
  };
}
