import { validateApprovers } from './approval-policy.mjs';
const refuse = node => { throw Object.assign(new Error(`Unsupported node: ${node ?? 'definition'}`), { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED' }); };
const only = (value, fields) => value && Object.keys(value).every(key => fields.includes(key));
const literal = value => {
  if (typeof value === 'string') return !value.includes('${');
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(literal);
  return value && typeof value === 'object' && Object.values(value).every(literal);
};

// One Falcone list of task types. A newer engine feature needs only a new entry here.
export const NATIVE_TASK_TYPES = Object.freeze(['functions.invoke', 'http.request', 'db.query', 'storage.put', 'storage.get', 'events.publish', 'email.send', 'llm.complete']);
export const NATIVE_NODE_KINDS = Object.freeze(['task', 'sequence', 'branch', 'parallel', 'wait', 'approval']);
// The native worker has no MongoDB executor. Checked when a native flow is saved or published.
export function assertNativeStepsAvailable(definition) {
  for (const trigger of definition?.triggers ?? []) {
    if (trigger.kind === 'cron' && trigger.options?.overlap !== undefined && trigger.options.overlap !== 'skip') {
      throw Object.assign(new Error('Native cron schedules support only options.overlap "skip"'), { statusCode: 422, code: 'FLOW_VALIDATION_FAILED',
        errors: [{ code: 'NATIVE_SCHEDULE_OVERLAP_UNSUPPORTED', message: 'Native cron schedules support only options.overlap "skip"' }] });
    }
  }
  const nodes = Array.isArray(definition?.nodes) ? definition.nodes : [];
  const errors = nodes.flatMap((node, index) => node?.type === 'task' && node.taskType === 'db.query' && node.input?.engine === 'mongo'
    ? [{ code: 'NATIVE_MONGO_UNAVAILABLE', nodeId: node.id, path: `/nodes/${index}/input/engine`, message: 'MongoDB steps are not available yet', params: { nodeId: node.id } }]
    : []);
  if (errors.length) throw Object.assign(new Error('MongoDB steps are not available yet'), { statusCode: 422, code: 'FLOW_VALIDATION_FAILED', errors });
}
const SHARED = ['id', 'type', 'name', 'description'];
const FIELDS = { approval: [...SHARED, 'approvers', 'timeout', 'onTimeout', 'next'], wait: [...SHARED, 'duration', 'next'], task: [...SHARED, 'taskType', 'input', 'retryPolicy', 'next'], sequence: [...SHARED, 'steps', 'next'], parallel: [...SHARED, 'branches', 'next'], branch: [...SHARED, 'arms', 'default'] };
const text = v => typeof v === 'string' && v.length > 0;

// The executor enforces approvers against the pinned definition; the engine does not accept this field.
const engineNode = node => {
  if (node.type !== 'approval') return node;
  const { approvers, ...rest } = node;
  return rest;
};

// Graph form: nodes pass through unchanged (except an approval node's `approvers`, below); only shape, kind, task type and field names are checked here.
// Expression and reachability rules stay with the engine, whose refusal is passed on with node id and reason.
function translateGraph(d) {
  const inputsOk = d.inputs === undefined || (d.inputs && typeof d.inputs === 'object' && !Array.isArray(d.inputs));
  if (!Array.isArray(d.nodes) || !d.nodes.length) refuse('definition');
  if (!inputsOk) refuse('inputs');
  const ids = new Set();
  for (const node of d.nodes) {
    if (!node || typeof node !== 'object' || !text(node.id) || ids.has(node.id)) refuse(node?.id);
    ids.add(node.id);
    if (node.type === 'approval') validateApprovers(node);
    if (!NATIVE_NODE_KINDS.includes(node.type) || !only(node, FIELDS[node.type])) refuse(node.id);
    if (node.type === 'task' && !NATIVE_TASK_TYPES.includes(node.taskType)) refuse(node.id);
    const refs = node.type === 'sequence' ? node.steps : node.type === 'parallel' ? node.branches : null;
    if (refs && (!Array.isArray(refs) || !refs.length || !refs.every(text))) refuse(node.id);
    if (node.next !== undefined && !text(node.next)) refuse(node.id);
    if (node.type === 'approval' && ((node.timeout !== undefined && !text(node.timeout)) || (node.onTimeout !== undefined && !['fail', 'reject'].includes(node.onTimeout)))) refuse(node.id);
    if (node.type === 'branch' && (!Array.isArray(node.arms) || !node.arms.every(a => a && typeof a === 'object' && only(a, ['when', 'next']) && text(a.when) && text(a.next)) || (node.default !== undefined && !text(node.default)))) refuse(node.id);
  }
  // Shape of the reference graph: every reference exists, no cycle, every node reachable from the first.
  const byId = new Map(d.nodes.map(n => [n.id, n]));
  const reached = new Set(), active = new Set();
  const walk = id => {
    const node = byId.get(id);
    if (!node) refuse(id);
    if (active.has(id)) refuse(id);
    if (reached.has(id)) return;
    reached.add(id); active.add(id);
    for (const child of [...(node.steps ?? []), ...(node.branches ?? []), ...(node.arms ?? []).map(a => a.next), ...(node.default ? [node.default] : []), ...(node.next ? [node.next] : [])]) walk(child);
    active.delete(id);
  };
  walk(d.nodes[0].id);
  for (const node of d.nodes) if (!reached.has(node.id)) refuse(node.id);
  const graph = { ...(d.inputs === undefined ? {} : { inputs: d.inputs }), nodes: d.nodes.map(engineNode) };
  return { apiVersion: 'v1.0', graph };
}

// Translate only semantics the alpha interpreter can preserve exactly.
export function translateNativeDefinition(body) {
  // Event starts carry input even when every function parameter is literal.
  const eventGraph = body.definition?.triggers?.some(trigger => trigger.kind === 'platform-event');
  // Triggers are executor metadata, outside the engine's immutable graph contract.
  if (body.definition && Object.hasOwn(body.definition, 'triggers')) {
    const { triggers: _triggers, ...definition } = body.definition;
    body = { ...body, definition };
  }
  if (eventGraph) {
    const { flowId, version, definition } = body;
    if (definition.apiVersion !== 'v1.0' || !only(definition, ['apiVersion', 'name', 'description', 'canvasMetadata', 'inputs', 'nodes'])) refuse('definition');
    return { flowRef: flowId, definitionVersion: String(version), definition: translateGraph(definition) };
  }
  try { return translateLegacy(body); } catch (error) {
    if (error?.code !== 'NATIVE_DEFINITION_REJECTED') throw error;
    const { flowId, version, definition: d } = body;
    if (!d || d.apiVersion !== 'v1.0' || !only(d, ['apiVersion', 'name', 'description', 'canvasMetadata', 'inputs', 'nodes'])) throw error;
    return { flowRef: flowId, definitionVersion: String(version), definition: translateGraph(d) };
  }
}

function translateLegacy({ flowId, version, definition: d }) {
  if (!d || !Array.isArray(d.nodes) || !d.nodes.length) refuse('definition');
  const nodes = new Map();
  for (const node of d.nodes) {
    if (typeof node?.id !== 'string' || !node.id || nodes.has(node.id)) refuse(node?.id);
    nodes.set(node.id, node);
    const fields = node.type === 'sequence' ? ['id', 'type', 'steps', 'name', 'description'] : ['id', 'type', 'taskType', 'input', 'name', 'description'];
    if (!['sequence', 'task'].includes(node.type) || !only(node, fields)) refuse(node.id);
  }
  if (d.apiVersion !== 'v1.0' || !only(d, ['apiVersion', 'name', 'description', 'canvasMetadata', 'nodes'])) refuse(d.nodes[0].id);
  const visited = new Set(), sequence = [];
  function visit(id) {
    const node = nodes.get(id);
    if (!node || visited.has(id)) refuse(id);
    visited.add(id);
    if (node.type === 'sequence') {
      if (!Array.isArray(node.steps) || !node.steps.length) refuse(id);
      node.steps.forEach(visit);
    } else {
      if (node.taskType !== 'functions.invoke' || !only(node.input, ['actionId', 'params']) || typeof node.input.actionId !== 'string' || !node.input.actionId || !literal(node.input.actionId) || !Object.hasOwn(node.input, 'params') || !literal(node.input.params)) refuse(id);
      sequence.push({ id, type: 'functions.invoke', target: node.input.actionId, input: { kind: 'literal', value: node.input.params } });
    }
  }
  visit(d.nodes[0].id);
  for (const node of d.nodes) if (!visited.has(node.id)) refuse(node.id);
  return { flowRef: flowId, definitionVersion: String(version), definition: { apiVersion: 'v1.0', sequence } };
}
