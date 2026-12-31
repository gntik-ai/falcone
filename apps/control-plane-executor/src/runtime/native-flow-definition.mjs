import { FLOW_MONGO_OPERATIONS, hasDocumentDatabase, MONGO_UNAVAILABLE_MESSAGE } from '../../../../packages/internal-contracts/src/flow-mongo.mjs';
import { validNativeRunTimeout as validRunTimeout } from '../../../../packages/internal-contracts/src/flow-native-limits.mjs';
import { validateApprovers } from './approval-policy.mjs';
const refuse = node => { throw Object.assign(new Error(`Unsupported node: ${node ?? 'definition'}`), { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED' }); };
const refuseStep = node => refuse(node.name ? `${node.id} (${node.name})` : node.id);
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
export const NATIVE_NODE_KINDS = Object.freeze(['task', 'sequence', 'branch', 'parallel', 'wait', 'approval', 'map', 'sub-flow']);
// Check literal document operations and installation availability before publication.
export function assertNativeStepsAvailable(definition, env = process.env) {
  for (const trigger of definition?.triggers ?? []) {
    if (trigger.kind === 'cron' && trigger.options?.overlap !== undefined && trigger.options.overlap !== 'skip') {
      throw Object.assign(new Error('Native cron schedules support only options.overlap "skip"'), { statusCode: 422, code: 'FLOW_VALIDATION_FAILED',
        errors: [{ code: 'NATIVE_SCHEDULE_OVERLAP_UNSUPPORTED', message: 'Native cron schedules support only options.overlap "skip"' }] });
    }
  }
  const nodes = (Array.isArray(definition?.nodes) ? definition.nodes : []).flatMap((node, index) => [
    { node, path: `/nodes/${index}` }, ...(node?.type === 'map' ? [{ node: node.body, path: `/nodes/${index}/body` }] : []),
  ]);
  if (definition?.onFailure) nodes.push({ node: definition.onFailure, path: '/onFailure' });
  const errors = nodes.flatMap(({ node, path }) => {
    if (node?.type !== 'task' || node.taskType !== 'db.query' || node.input?.engine !== 'mongo') return [];
    const unavailable = !hasDocumentDatabase(env);
    if (!unavailable && FLOW_MONGO_OPERATIONS.includes(node.input.operation)) return [];
    return [{ code: unavailable ? 'NATIVE_MONGO_UNAVAILABLE' : 'UNSUPPORTED_OPERATION', nodeId: node.id,
      path: `${path}/input/${unavailable ? 'engine' : 'operation'}`,
      message: unavailable ? MONGO_UNAVAILABLE_MESSAGE : `Step "${node.id}" requires a literal MongoDB operation: ${FLOW_MONGO_OPERATIONS.join(', ')}`,
      params: { nodeId: node.id } }];
  });
  if (errors.length) throw Object.assign(new Error(errors[0].message), { statusCode: 422, code: 'FLOW_VALIDATION_FAILED', errors });
}
const SHARED = ['id', 'type', 'name', 'description'];
const FIELDS = { approval: [...SHARED, 'approvers', 'timeout', 'onTimeout', 'next'], wait: [...SHARED, 'duration', 'next'], task: [...SHARED, 'taskType', 'input', 'retryPolicy', 'next'], sequence: [...SHARED, 'steps', 'next'], parallel: [...SHARED, 'branches', 'next'], branch: [...SHARED, 'arms', 'default'] };
FIELDS.map = [...SHARED, 'collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body', 'next'];
FIELDS['sub-flow'] = [...SHARED, 'flowId', 'flowVersion', 'compiledPlanHash', 'input', 'next'];
const text = v => typeof v === 'string' && v.length > 0;


// Approval policy stays with the executor; pinned child references use the engine's field names.
const engineNode = node => {
  if (node.type === 'map') return { ...node, body: engineNode(node.body) };
  if (node.type === 'sub-flow') {
    const { flowId, flowVersion, ...rest } = node;
    return { ...rest, flowRef: flowId, definitionVersion: flowVersion };
  }
  if (node.type !== 'approval') return node;
  const { approvers, ...rest } = node;
  return rest;
};

// Graph form preserves node payloads except executor-owned approval policy and child reference names.
// Expression and reachability rules stay with the engine, whose refusal is passed on with node id and reason.
function translateGraph(d) {
  if (d.timeout !== undefined && !validRunTimeout(d.timeout)) refuse('timeout');
  const inputsOk = d.inputs === undefined || (d.inputs && typeof d.inputs === 'object' && !Array.isArray(d.inputs));
  if (!Array.isArray(d.nodes) || !d.nodes.length) refuse('definition');
  if (!inputsOk) refuse('inputs');
  const ids = new Set();
  for (const node of [...d.nodes, ...d.nodes.filter(node => node?.type === 'map').map(node => node.body), ...(d.onFailure ? [d.onFailure] : [])]) {
    if (ids.has(node?.id)) refuse(node?.id);
    ids.add(node?.id);
  }
  ids.clear();
  for (const node of d.nodes) {
    if (!node || typeof node !== 'object' || !text(node.id) || ids.has(node.id)) refuse(node?.id);
    ids.add(node.id);
    if (node.type === 'approval') validateApprovers(node);
    if (!NATIVE_NODE_KINDS.includes(node.type) || !only(node, FIELDS[node.type])) refuse(node.id);
    if (node.type === 'task' && !NATIVE_TASK_TYPES.includes(node.taskType)) refuse(node.id);
    if (node.type === 'sub-flow' && (!text(node.flowId) || !text(node.flowVersion) || !/^sha256:[a-f0-9]{64}$/.test(node.compiledPlanHash ?? '') || (node.input !== undefined && (!node.input || typeof node.input !== 'object' || Array.isArray(node.input) || Buffer.byteLength(JSON.stringify(node.input)) > 256 * 1024)))) refuseStep(node);
    if (node.type === 'map') {
      if (d.apiVersion !== 'v1.1' || !text(node.collection) || !Number.isInteger(node.maxItems) || node.maxItems < 1 || node.maxItems > 200 || !Number.isInteger(node.maxConcurrency) || node.maxConcurrency < 1 || node.maxConcurrency > 10 || !node.failurePolicy || !only(node.failurePolicy, ['mode']) || !['continue', 'fail-fast'].includes(node.failurePolicy.mode) || !node.body || !['task', 'sub-flow'].includes(node.body.type) || node.body.next !== undefined) refuseStep(node);
      try { translateGraph({ apiVersion: d.apiVersion, nodes: [node.body] }); } catch { refuseStep(node); }
    }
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
  if (d.onFailure !== undefined) {
    if (!d.onFailure || d.onFailure.type !== 'task' || d.onFailure.next !== undefined || ids.has(d.onFailure.id)) refuse(d.onFailure?.id ?? 'onFailure');
    translateGraph({ apiVersion: d.apiVersion, nodes: [d.onFailure] });
  }
  const graph = { ...(d.inputs === undefined ? {} : { inputs: d.inputs }), nodes: d.nodes.map(engineNode),
    ...(d.timeout === undefined ? {} : { timeout: d.timeout }), ...(d.onFailure === undefined ? {} : { onFailure: engineNode(d.onFailure) }) };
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
    if (!['v1.0', 'v1.1'].includes(definition.apiVersion) || !only(definition, ['apiVersion', 'name', 'description', 'canvasMetadata', 'inputs', 'nodes', 'timeout', 'onFailure'])) refuse('definition');
    const translated = translateGraph(definition);
    for (const [name, input] of Object.entries(definition.inputs ?? {})) {
      if (name === 'event' ? input?.type !== 'object' : input?.required === true && !Object.hasOwn(input, 'default')) refuse(`inputs.${name}`);
    }
    translated.graph.inputs = { event: { type: 'object' }, ...definition.inputs };
    return { flowRef: flowId, definitionVersion: String(version), definition: translated };
  }
  try { return translateLegacy(body); } catch (error) {
    if (error?.code !== 'NATIVE_DEFINITION_REJECTED') throw error;
    const { flowId, version, definition: d } = body;
    if (!d || !['v1.0', 'v1.1'].includes(d.apiVersion) || !only(d, ['apiVersion', 'name', 'description', 'canvasMetadata', 'inputs', 'nodes', 'timeout', 'onFailure'])) throw error;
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
