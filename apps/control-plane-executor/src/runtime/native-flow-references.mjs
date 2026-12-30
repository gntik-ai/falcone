import { translateNativeDefinition, assertNativeStepsAvailable } from './native-flow-definition.mjs';

export function subFlowReferences(definition) {
  return (definition?.nodes ?? []).flatMap(node => node.type === 'sub-flow' ? [node]
    : node.type === 'map' && node.body?.type === 'sub-flow' ? [node.body] : []);
}

const reject = (step, reason) => {
  throw Object.assign(new Error(`Sub-flow step "${step.name ?? step.id}": ${reason}`), {
    statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED',
  });
};

// Resolve only scoped immutable versions. Caller-supplied plan hashes are never trusted.
export async function pinNativeSubFlows({ definition, flowId, identity, store, acceptDefinition }) {
  const pinned = structuredClone(definition);
  const scope = { tenantId: identity.tenantId, workspaceId: identity.workspaceId };
  const definitions = new Map();
  const resolved = new Map();
  let distinct = 0;
  const maxDepth = 32, maxReferences = 100;
  async function resolve(step, ancestors) {
    if (ancestors.size > maxDepth) reject(step, `reference depth exceeds ${maxDepth}`);
    if (ancestors.has(step.flowId)) reject(step, 'reference would contain the calling flow');
    if (!definitions.has(step.flowId)) definitions.set(step.flowId, await store.getDefinition({ ...scope, flowId: step.flowId }));
    const child = definitions.get(step.flowId);
    if (!child?.publishedVersion) reject(step, 'flow has no published version in this workspace');
    const version = step.flowVersion ?? String(child.publishedVersion);
    if (!/^[1-9][0-9]*$/.test(version) || Number(version) > 2147483647) reject(step, 'invalid published version');
    const key = `${step.flowId}@${version}`;
    const cached = resolved.get(key);
    if (cached) {
      // A cached subtree still has to fit this path and avoid every ancestor flow.
      if ([...ancestors].some(id => cached.descendants.has(id))) reject(step, 'reference would contain the calling flow');
      if (ancestors.size + cached.height > maxDepth + 1) reject(step, `reference depth exceeds ${maxDepth}`);
      step.flowVersion = String(version);
      step.compiledPlanHash = cached.hash;
      return cached;
    }
    if (++distinct > maxReferences) reject(step, `distinct references exceed ${maxReferences}`);
    const row = await store.getVersion({ ...scope, flowId: step.flowId, version: Number(version), includeDefinition: true });
    if (!row) reject(step, 'published version does not exist in this workspace');
    const childDefinition = structuredClone(row.definition);
    try { assertNativeStepsAvailable(childDefinition); } catch (error) { reject(step, error.message); }
    const path = new Set([...ancestors, step.flowId]);
    const descendants = new Set([step.flowId]);
    let height = 1;
    for (const reference of subFlowReferences(childDefinition)) {
      const nested = await resolve(reference, path);
      for (const id of nested.descendants) descendants.add(id);
      height = Math.max(height, 1 + nested.height);
    }
    if (!acceptDefinition) reject(step, 'native definition service is unavailable');
    const accepted = await acceptDefinition(identity, { flowId: step.flowId, version: Number(version), definition: childDefinition });
    if (!/^sha256:[a-f0-9]{64}$/.test(accepted?.compiledPlanHash ?? '')) reject(step, 'native definition service returned an invalid plan hash');
    step.flowVersion = String(version);
    step.compiledPlanHash = accepted.compiledPlanHash;
    const result = { hash: accepted.compiledPlanHash, descendants, height };
    resolved.set(key, result);
    return result;
  }
  for (const step of subFlowReferences(pinned)) await resolve(step, new Set([flowId]));
  // Check the completed graph before a durable version can be written.
  translateNativeDefinition({ flowId, version: 1, definition: pinned });
  return pinned;
}

export async function publishedFlowUsers({ identity, flowId, store }) {
  return store.publishedFlowUsers({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
}
