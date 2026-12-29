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
