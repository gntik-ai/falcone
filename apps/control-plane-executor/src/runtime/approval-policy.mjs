const error = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

export function validateApprovers(node) {
  if (node.approvers === undefined) return;
  if (!Array.isArray(node.approvers) || node.approvers.length > 20
    || !node.approvers.every(entry => typeof entry === 'string' && /^(user|role):[^\s:][^\r\n]*$/.test(entry) && entry === entry.trim())) {
    const failure = error(422, 'INVALID_APPROVERS', `Invalid approvers for step "${node.name ?? node.id}": use at most 20 user:<name or id> or role:<role> entries`);
    failure.errors = [{ code: failure.code, nodeId: node.id, path: `nodes.${node.id}.approvers`, message: failure.message, params: { nodeId: node.id, stepName: node.name ?? node.id } }];
    throw failure;
  }
}

export function validateDefinitionApprovers(definition) {
  if (Array.isArray(definition?.nodes)) {
    for (const node of definition.nodes) if (node?.type === 'approval') validateApprovers(node);
  }
}

// Recorded as the audit's `matchedApprover` when an administrator decides for deleted approvers.
export const ORPHANED_APPROVER_MATCH = 'workspace-admin:no-named-user-exists';

export async function matchApprover(node, identity, readRoles, authorization, readOverride) {
  if (node.approvers === undefined) return null;
  const users = identity.keyId ? [identity.keyId] : identity.platformCaller ? [identity.actorId] : [identity.actorId, identity.username];
  const entries = Array.isArray(node.approvers) ? node.approvers.filter(entry => typeof entry === 'string') : [];
  const direct = entries.find(entry => entry.startsWith('user:') && users.includes(entry.slice(5)));
  if (direct) return direct;
  if (!identity.platformCaller && !identity.serviceAccount && !identity.keyId && entries.some(entry => entry.startsWith('role:'))) {
    let roles;
    try {
      roles = await readRoles(identity, authorization);
      if (!Array.isArray(roles) || !roles.every(role => typeof role === 'string')) throw new Error('Invalid roles response');
    } catch (failure) {
      if ((failure.statusCode ?? failure.status) === 404) roles = [];
      else throw error(503, 'APPROVER_IDENTITY_UNAVAILABLE_RETRY', 'Cannot check approval roles; please retry');
    }
    const matched = entries.find(entry => entry.startsWith('role:') && roles.includes(entry.slice(5)));
    if (matched) return matched;
  }
  // Only steps that name users and nothing else: a role can be given to somebody else.
  const named = Array.isArray(node.approvers) && node.approvers.length > 0 && entries.length === node.approvers.length
    && entries.every(entry => entry.startsWith('user:'));
  if (named && readOverride && authorization && !identity.platformCaller && !identity.serviceAccount && !identity.keyId) {
    let eligible;
    try { eligible = await readOverride(identity, authorization, entries.map(entry => entry.slice(5))); }
    catch { throw error(503, 'APPROVER_IDENTITY_UNAVAILABLE_RETRY', 'Cannot check approvers; please retry'); }
    if (eligible === true) return ORPHANED_APPROVER_MATCH;
  }
  throw error(403, 'APPROVER_NOT_ALLOWED', 'Only a named approver may decide this step');
}
