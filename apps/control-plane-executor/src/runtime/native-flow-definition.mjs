import { FLOW_MONGO_OPERATIONS, hasDocumentDatabase, MONGO_UNAVAILABLE_MESSAGE } from '../../../../packages/internal-contracts/src/flow-mongo.mjs';
import { NATIVE_MAX_DURATION_MS, nativeDurationMs, validNativeRunTimeout as validRunTimeout } from '../../../../packages/internal-contracts/src/flow-native-limits.mjs';
import { hasValidTemplateTokens } from '../../../../packages/internal-contracts/src/flow-definition-validator.mjs';
import { validateApprovers } from './approval-policy.mjs';
// Why a definition is refused. Each key is also the `params.reason` the designer translates.
const REASONS = {
  unsupported_definition: () => 'the flow has a field or DSL version the native engine does not support',
  run_timeout: () => 'the run time limit is not supported',
  flow_inputs: () => 'the flow inputs are not supported',
  duplicate_id: () => 'the step ID is used more than once',
  invalid_step: () => 'the step has no valid ID',
  unsupported_step: () => 'the step kind, or one of its settings, is not supported',
  unsupported_type: ({ taskType }) => `the task type "${taskType}" cannot run on this installation`,
  missing_fields: ({ fields }) => `required fields are empty: ${fields}`,
  sub_flow_settings: () => 'the sub-flow settings are incomplete or not supported',
  loop_settings: () => 'the loop settings are incomplete or not supported',
  invalid_connections: () => 'the connections of the step are not valid',
  approval_settings: () => 'the approval settings are not valid',
  branch_settings: () => 'the branch conditions are incomplete',
  missing_step: () => 'a connection leads to this step, which does not exist',
  cycle: () => 'the connections lead back to this step, forming a cycle',
  unreachable: () => 'it is not connected: no path leads to it from the first step',
  failure_step: () => 'the failure step is not supported',
  wait_duration: () => 'the wait must be an ISO 8601 duration of at most 30 days, without years or months',
  retry_policy: () => 'the retry settings are not valid',
  invalid_expression: () => 'an expression of the step cannot be read',
  input_too_large: () => 'the input of the step is larger than 1 MiB',
  too_many_branches: () => 'a parallel step supports at most 32 branches',
  shared_step: () => 'more than one branch of a parallel step leads to it',
  too_many_steps: () => 'the flow has more than 200 steps',
  input_default: ({ name }) => `the default value of the input "${name}" does not match its type`,
  definition_too_large: () => 'the flow is larger than 1 MiB',
  sub_flow_input: () => 'the child flow accepts no input, so remove the input of this step',
  sub_flow_depth: ({ limit }) => `its child flows are nested more than ${limit} levels deep`,
};
// Settings of the flow itself; every other refusal belongs to a step.
const FLOW_REASONS = ['unsupported_definition', 'run_timeout', 'flow_inputs', 'too_many_steps', 'input_default', 'definition_too_large'];
export function problem(nodeId, reason, params = {}) {
  const step = FLOW_REASONS.includes(reason) ? null : nodeId ?? null;
  return { code: 'NATIVE_DEFINITION_REJECTED', nodeId: step, message: `${step === null ? 'The flow' : `Step "${step}"`}: ${REASONS[reason](params)}`,
    params: { ...params, reason, ...(step === null ? {} : { nodeId: step }) } };
}
const rejection = (message, errors) => Object.assign(new Error(message), { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED', errors });
const refuse = (node, reason = 'unsupported_definition', params) => { throw rejection(`Unsupported node: ${node ?? 'definition'}`, [problem(node, reason, params)]); };
const refuseStep = (node, reason) => { throw rejection(`Unsupported node: ${node.name ? `${node.id} (${node.name})` : node.id}`, [problem(node.id, reason)]); };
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
// Fields without which the worker's step fails. A text listed in MAY_BE_EMPTY only has to be present.
// db.query has none: the executor defaults its engine and operation, and MongoDB is checked separately.
const REQUIRED_INPUT = {
  'functions.invoke': ['actionId'], 'http.request': ['url'], 'storage.put': ['bucketId', 'objectKey', 'body'],
  'storage.get': ['bucketId', 'objectKey'], 'events.publish': ['topic', 'messages'], 'email.send': ['to', 'subject'], 'llm.complete': ['model'],
};
const MAY_BE_EMPTY = ['body', 'subject'];
const isEmpty = (value, field) => value === undefined || value === null || (value === '' && !MAY_BE_EMPTY.includes(field))
  || (Array.isArray(value) && !value.length);
const references = node => [...(node.steps ?? []), ...(node.branches ?? []), ...(node.arms ?? []).map(a => a.next), ...(node.default ? [node.default] : []), ...(node.next ? [node.next] : []), ...(node.onError ? [node.onError.next] : [])];

// The engine compiler's rules that neither the flow schema, the semantic validation nor the translation
// below enforce (packages/engine/src/graph in gntik-ai/falcone-workflow).
const MAX_BYTES = 1024 * 1024;
const matchesType = (value, type) => type === 'array' ? Array.isArray(value)
  : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : type === 'number' ? Number.isFinite(value) : typeof value === type;
const tooLarge = value => Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES;
const readableExpression = source => {
  const expression = source.startsWith('${') ? source.slice(2, -1) : source;
  if (!expression.length || expression.length > 4096) return false;
  try { return hasValidTemplateTokens(expression); } catch { return false; }
};
const validWait = value => (value.startsWith('${') && value.endsWith('}')) || nativeDurationMs(value) <= NATIVE_MAX_DURATION_MS;
function validRetryPolicy(policy) {
  const { maxAttempts, initialInterval, maximumInterval, timeouts = {} } = policy;
  if (maxAttempts > 20) return false;
  if ([initialInterval, maximumInterval].some(value => value !== undefined && Number.isNaN(nativeDurationMs(value)))) return false;
  if (!Object.values(timeouts).every(value => nativeDurationMs(value) > 0)) return false;
  if (policy.nonRetryableErrors?.includes('')) return false;
  return !(nativeDurationMs(timeouts.heartbeat) > nativeDurationMs(timeouts.startToClose));
}
// Why the engine would refuse the settings of one step, or undefined.
function settingsReason(node) {
  if (node.type === 'wait' && !validWait(node.duration)) return 'wait_duration';
  if (node.type === 'approval' && node.timeout !== undefined && Number.isNaN(nativeDurationMs(node.timeout))) return 'approval_settings';
  if ((node.type === 'sequence' && !node.steps.length) || (node.type === 'parallel' && !node.branches.length)) return 'invalid_connections';
  if (node.type === 'parallel' && node.branches.length > 32) return 'too_many_branches';
  if (node.type === 'branch' && !node.arms.every(arm => readableExpression(arm.when))) return 'invalid_expression';
  if (node.type === 'map' && !readableExpression(node.collection)) return 'invalid_expression';
  if (node.type === 'task' && node.retryPolicy !== undefined && !validRetryPolicy(node.retryPolicy)) return 'retry_policy';
  if (node.type === 'task' && node.taskType !== 'functions.invoke' && node.input !== undefined && tooLarge(node.input)) return 'input_too_large';
}
// Branches of a parallel step run at the same time, so no step may be reached through two of them.
// Alternatives of a branch step may meet again. Expects known references and no cycle.
function stepsSharedByBranches(nodes, byId) {
  const cache = new Map(), shared = new Set();
  const walk = id => {
    const node = byId.get(id);
    if (!node) return new Set();
    if (cache.has(id)) return cache.get(id);
    const result = new Set([id]);
    cache.set(id, result);
    // The branches come first among the references; a following step may name one of them again.
    for (const [index, child] of references(node).entries()) {
      const disjoint = node.type === 'parallel' && index < node.branches.length;
      for (const key of walk(child)) {
        if (disjoint && result.has(key)) shared.add(key);
        result.add(key);
      }
    }
    return result;
  };
  if (nodes.length) walk(nodes[0].id);
  // Report where the branches first meet, not every step after that point.
  const followers = new Set([...shared].flatMap(id => references(byId.get(id))));
  return [...shared].filter(id => !followers.has(id));
}

// Publication only: every step must be able to run. Drafts and already published versions are not held to this.
// Expects a definition that passed the schema and semantic validation (known references, no cycle).
export function assertNativeStartable(definition) {
  const nodes = definition?.nodes ?? [];
  const byId = new Map(nodes.map(node => [node.id, node]));
  const reached = new Set();
  const pending = nodes.length ? [nodes[0].id] : [];
  while (pending.length) {
    const id = pending.pop();
    if (reached.has(id) || !byId.has(id)) continue;
    reached.add(id);
    pending.push(...references(byId.get(id)));
  }
  const errors = nodes.filter(node => !reached.has(node.id)).map(node => problem(node.id, 'unreachable'));
  if (nodes.length > 200) errors.push(problem(null, 'too_many_steps'));
  for (const [name, field] of Object.entries(definition?.inputs ?? {})) {
    if (Object.hasOwn(field, 'default') && !matchesType(field.default, field.type)) errors.push(problem(null, 'input_default', { name }));
  }
  errors.push(...stepsSharedByBranches(nodes, byId).map(id => problem(id, 'shared_step')));
  const steps = [...nodes, ...nodes.filter(node => node.type === 'map').map(node => node.body), ...(definition?.onFailure ? [definition.onFailure] : [])];
  for (const node of steps) {
    if (!node) continue;
    const reason = settingsReason(node);
    if (reason) errors.push(problem(node.id, reason));
    if (node.type !== 'task') continue;
    if (!NATIVE_TASK_TYPES.includes(node.taskType)) { errors.push(problem(node.id, 'unsupported_type', { taskType: node.taskType })); continue; }
    const fields = (REQUIRED_INPUT[node.taskType] ?? []).filter(field => isEmpty(node.input?.[field], field));
    if (fields.length) errors.push(problem(node.id, 'missing_fields', { fields: fields.join(', ') }));
  }
  if (errors.length) throw rejection(errors.map(error => error.message).join('; '), errors);
}
const SHARED = ['id', 'type', 'name', 'description'];
const FIELDS = { approval: [...SHARED, 'approvers', 'timeout', 'onTimeout', 'next', 'form', 'reminders'], wait: [...SHARED, 'duration', 'next'], task: [...SHARED, 'taskType', 'input', 'retryPolicy', 'next'], sequence: [...SHARED, 'steps', 'next'], parallel: [...SHARED, 'branches', 'next'], branch: [...SHARED, 'arms', 'default'] };
FIELDS.map = [...SHARED, 'collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body', 'next'];
FIELDS['sub-flow'] = [...SHARED, 'flowId', 'flowVersion', 'compiledPlanHash', 'input', 'next'];
for (const type of ['task', 'sub-flow', 'map', 'approval']) FIELDS[type].push('onError');
const text = v => typeof v === 'string' && v.length > 0;


// The engine evaluates every "${" in a task input, so names travel encoded.
const encoded = value => Buffer.from(String(value).slice(0, 200), 'utf8').toString('base64url');
// `reminders` become the engine's notices: the email task with a fixed input. The worker writes the mail.
function approvalNotices({ to, subject, text, onStart, after, every, max }, node, flowName) {
  const limit = node.timeout === undefined ? NaN : nativeDurationMs(node.timeout);
  const approvalReminder = { flow: encoded(flowName ?? ''), step: encoded(node.name || node.id),
    // The first mail of a step carries no "Reminder n".
    labelFrom: onStart ? 1 : 2, ...(Number.isFinite(limit) ? { timeoutMs: limit } : {}) };
  return {
    task: { taskType: 'email.send', input: { to, ...(subject === undefined ? {} : { subject }), ...(text === undefined ? {} : { text }), approvalReminder } },
    ...(onStart === undefined ? {} : { onStart }), ...(after === undefined ? {} : { remindAfter: after }),
    ...(every === undefined ? {} : { repeatEvery: every }), ...(max === undefined ? {} : { maxReminders: max }),
  };
}

// Approval policy stays with the executor; pinned child references use the engine's field names.
const engineNode = (node, flowName) => {
  if (node.type === 'map') return { ...node, body: engineNode(node.body, flowName) };
  if (node.type === 'sub-flow') {
    const { flowId, flowVersion, ...rest } = node;
    return { ...rest, flowRef: flowId, definitionVersion: flowVersion };
  }
  if (node.type !== 'approval') return node;
  const { approvers, reminders, ...rest } = node;
  return reminders === undefined ? rest : { ...rest, notices: approvalNotices(reminders, node, flowName) };
};

// Graph form preserves node payloads except executor-owned approval policy and child reference names.
// Expression and reachability rules stay with the engine, whose refusal is passed on with node id and reason.
function translateGraph(d) {
  if (d.timeout !== undefined && !validRunTimeout(d.timeout)) refuse('timeout', 'run_timeout');
  const inputsOk = d.inputs === undefined || (d.inputs && typeof d.inputs === 'object' && !Array.isArray(d.inputs));
  if (!Array.isArray(d.nodes) || !d.nodes.length) refuse('definition');
  if (!inputsOk) refuse('inputs', 'flow_inputs');
  const ids = new Set();
  for (const node of [...d.nodes, ...d.nodes.filter(node => node?.type === 'map').map(node => node.body), ...(d.onFailure ? [d.onFailure] : [])]) {
    if (ids.has(node?.id)) refuse(node?.id, 'duplicate_id');
    ids.add(node?.id);
  }
  ids.clear();
  for (const node of d.nodes) {
    if (!node || typeof node !== 'object' || !text(node.id) || ids.has(node.id)) refuse(node?.id, 'invalid_step');
    ids.add(node.id);
    if (node.type === 'approval') validateApprovers(node);
    if (!NATIVE_NODE_KINDS.includes(node.type) || !only(node, FIELDS[node.type])) refuse(node.id, 'unsupported_step');
    if (node.type === 'task' && !NATIVE_TASK_TYPES.includes(node.taskType)) refuse(node.id, 'unsupported_type', { taskType: node.taskType });
    if (node.type === 'sub-flow' && (!text(node.flowId) || !text(node.flowVersion) || !/^sha256:[a-f0-9]{64}$/.test(node.compiledPlanHash ?? '') || (node.input !== undefined && (!node.input || typeof node.input !== 'object' || Array.isArray(node.input) || Buffer.byteLength(JSON.stringify(node.input)) > 256 * 1024)))) refuseStep(node, 'sub_flow_settings');
    if (node.type === 'map') {
      if (d.apiVersion !== 'v1.1' || !text(node.collection) || !Number.isInteger(node.maxItems) || node.maxItems < 1 || node.maxItems > 200 || !Number.isInteger(node.maxConcurrency) || node.maxConcurrency < 1 || node.maxConcurrency > 10 || !node.failurePolicy || !only(node.failurePolicy, ['mode']) || !['continue', 'fail-fast'].includes(node.failurePolicy.mode) || !node.body || !['task', 'sub-flow'].includes(node.body.type) || node.body.next !== undefined || node.body.onError !== undefined) refuseStep(node, 'loop_settings');
      try { translateGraph({ apiVersion: d.apiVersion, nodes: [node.body] }); } catch { refuseStep(node, 'loop_settings'); }
    }
    if (node.onError !== undefined && (!only(node.onError, ['next']) || !text(node.onError.next))) refuse(node.id, 'invalid_connections');
    const refs = node.type === 'sequence' ? node.steps : node.type === 'parallel' ? node.branches : null;
    if (refs && (!Array.isArray(refs) || !refs.length || !refs.every(text))) refuse(node.id, 'invalid_connections');
    if (node.next !== undefined && !text(node.next)) refuse(node.id, 'invalid_connections');
    if (node.type === 'approval' && ((node.timeout !== undefined && !text(node.timeout)) || (node.onTimeout !== undefined && !['fail', 'reject'].includes(node.onTimeout)))) refuse(node.id, 'approval_settings');
    if (node.type === 'branch' && (!Array.isArray(node.arms) || !node.arms.every(a => a && typeof a === 'object' && only(a, ['when', 'next']) && text(a.when) && text(a.next)) || (node.default !== undefined && !text(node.default)))) refuse(node.id, 'branch_settings');
  }
  // Shape of the reference graph: every reference exists, no cycle, every node reachable from the first.
  const byId = new Map(d.nodes.map(n => [n.id, n]));
  const reached = new Set(), active = new Set();
  const walk = id => {
    const node = byId.get(id);
    if (!node) refuse(id, 'missing_step');
    if (active.has(id)) refuse(id, 'cycle');
    if (reached.has(id)) return;
    reached.add(id); active.add(id);
    for (const child of references(node)) walk(child);
    active.delete(id);
  };
  walk(d.nodes[0].id);
  for (const node of d.nodes) if (!reached.has(node.id)) refuse(node.id, 'unreachable');
  if (d.onFailure !== undefined) {
    if (!d.onFailure || d.onFailure.type !== 'task' || d.onFailure.next !== undefined || d.onFailure.onError !== undefined || ids.has(d.onFailure.id)) refuse(d.onFailure?.id ?? 'onFailure', 'failure_step');
    translateGraph({ apiVersion: d.apiVersion, nodes: [d.onFailure] });
  }
  const graph = { ...(d.inputs === undefined ? {} : { inputs: d.inputs }), nodes: d.nodes.map(node => engineNode(node, d.name)),
    ...(d.timeout === undefined ? {} : { timeout: d.timeout }), ...(d.onFailure === undefined ? {} : { onFailure: engineNode(d.onFailure, d.name) }) };
  // The limit counts the graph as sent, with the pinned sub-flow plan hashes.
  if (tooLarge({ apiVersion: 'v1.0', graph })) refuse('definition', 'definition_too_large');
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
      if (name === 'event' ? input?.type !== 'object' : input?.required === true && !Object.hasOwn(input, 'default')) refuse(`inputs.${name}`, 'flow_inputs');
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
