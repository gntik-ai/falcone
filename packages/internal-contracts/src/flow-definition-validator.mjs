import { nativeDurationMs, validNativeRunTimeout } from './flow-native-limits.mjs';
import { parseFlowCron, flowCatchupMs } from './flow-cron.mjs';
/**
 * Semantic validator for the Falcone flow DSL.
 *
 * This module is the single shared implementation of the semantic rules that JSON
 * Schema cannot express (unique IDs, acyclic graph, resolvable references, parseable
 * CEL expressions, known task types). It is intentionally placed in
 * `@in-falcone/internal-contracts` so the control-plane validate endpoint and the
 * console editors import the identical rule set and the identical stable error codes
 * (`FLW-E001`…`FLW-E009`) — see flow-definition.json and the workflows spec for the
 * normative code↔rule table.
 *
 * Structural validation (apiVersion enum, required fields, node-type enum,
 * additionalProperties:false) is the job of the JSON Schema (flow-definition.json) and
 * is NOT duplicated here. Callers typically run JSON Schema first, then this validator.
 *
 * Engine boundary: expression parsing (FLW-E005) is delegated to an injectable
 * expression engine. The default engine wraps `cel-js` (the engine chosen in ADR-11);
 * a caller may pass `{ expressionEngine }` to swap it (e.g. the validated JSONata
 * fallback) without touching the rule logic.
 *
 * Reference resolution (FLW-E004) and the task-type catalog (FLW-E006) are also
 * injectable seams: when no resolver / catalog is supplied the corresponding rule is a
 * no-op (the contract explicitly scopes FLW-E004 to "when a resolver is provided" and
 * FLW-E006 to "the catalog provided to the validator").
 */

import { parse as celParse } from './cel-parser.mjs';

/**
 * Normative code↔rule table. Kept in sync with flow-definition.json and the
 * workflows spec delta. Exported so consumers can render diagnostics catalogs.
 */
export const FLOW_VALIDATION_ERROR_CODES = Object.freeze({
  'FLW-E001': 'Node IDs MUST be unique within the flow document',
  'FLW-E002': 'The node graph MUST be acyclic (no cycle reachable via next, onError, branches, steps, or arm edges)',
  'FLW-E003': 'Every node ID referenced in an edge MUST exist in the nodes array',
  'FLW-E004': "Every sub-flow node's flowId + flowVersion reference MUST be resolvable at validation time when a resolver is provided",
  'FLW-E005': 'Expression strings MUST be parseable by the configured expression engine',
  'FLW-E006': 'Every taskType value MUST exist in the task-type catalog provided to the validator',
  'FLW-E007': 'A cron trigger schedule field MUST be a valid POSIX cron expression (5 or 6 fields)',
  'FLW-E008': "A wait node's duration field MUST be a valid ISO 8601 duration string",
  'FLW-E009': 'A branch node MUST have at least two condition arms or one condition arm plus a default arm'
});

/**
 * Default expression engine: CEL via cel-js (ADR-11). `parse(expr)` returns
 * `{ isSuccess: boolean, errors?: [...] }` for cel-js@0.5.0.
 *
 * @type {{ parse(expression: string): { ok: boolean } }}
 */
export const defaultExpressionEngine = Object.freeze({
  name: 'cel',
  parse(expression) {
    try {
      const result = celParse(expression);
      return { ok: result?.isSuccess === true };
    } catch {
      return { ok: false };
    }
  }
});

// cel-js parse() omits lexer errors. Its public CST retains token offsets, so check
// that every gap contains only the lexer's skipped whitespace or line comments.
// The token-repair adapter preserves offsets and works in the console browser bundle.
export function hasValidTemplateTokens(source) {
  const result = celParse(source);
  if (!result.isSuccess) return false;
  const tokens = [];
  const visit = (node) => {
    if (node.children) Object.values(node.children).flat().forEach(visit);
    else if (typeof node.startOffset === 'number') tokens.push(node);
  };
  visit(result.cst);
  tokens.sort((a, b) => a.startOffset - b.startOffset);
  let end = 0;
  for (const token of tokens) {
    if (source.slice(end, token.startOffset).replace(/\s+|\/\/[^\n]*/g, '')) return false;
    end = token.endOffset + 1;
  }
  return !source.slice(end).replace(/\s+|\/\/[^\n]*/g, '');
}

/**
 * The step an expression names whose id the engine cannot read as a name (an exact
 * keyword such as `as`, `true` or `null`). Ask the engine so no word list can drift.
 *
 * @returns {string|undefined}
 */
export function findUnusableStepName(expression, stepIds, expressionEngine = defaultExpressionEngine) {
  // Blank out string literals. The closing quote is optional so a match never fails after its opening
  // quote: an unterminated literal is consumed once, not rescanned from every later quote.
  const code = String(expression).replace(/"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?/g, '""');
  return [...stepIds].find((id) => {
    if (typeof id !== 'string' || !id) return false;
    const name = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // `<anything>.id` or a leading `id.`, as a whole name.
    return new RegExp(`(?:\\.${name}(?![\\w-])|(?<![\\w.-])${name}(?=\\.))`).test(code)
      && !expressionEngine.parse(`nodes.${id}`).ok;
  });
}

const ISO8601_DURATION = /^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(?:\.\d+)?S)?)?$/;

function isValidIso8601Duration(value) {
  return typeof value === 'string' && value.length > 0 && ISO8601_DURATION.test(value);
}

function isValidCronExpression(value) {
  if (typeof value !== 'string') return false;
  const fields = value.trim().split(/\s+/).filter(Boolean);
  return fields.length === 5 || fields.length === 6;
}

/**
 * Collect every (sourceNodeId, targetNodeId, edgeKind) edge declared by a node.
 */
function outgoingEdges(node) {
  const edges = [];
  const push = (target, kind) => {
    if (typeof target === 'string' && target.length > 0) {
      edges.push({ target, kind });
    }
  };

  if (typeof node.next === 'string') push(node.next, 'next');
  push(node.onError?.next, 'onError');

  switch (node.type) {
    case 'sequence':
      for (const step of node.steps ?? []) push(step, 'steps');
      break;
    case 'parallel':
      for (const branch of node.branches ?? []) push(branch, 'branches');
      break;
    case 'branch':
      for (const arm of node.arms ?? []) push(arm?.next, 'arm');
      push(node.default, 'default');
      break;
    default:
      break;
  }

  return edges;
}

function collectExpressions(node, nativeFlow) {
  const expressions = [];
  if (node?.type === 'branch') {
    for (const arm of node.arms ?? []) {
      if (typeof arm?.when === 'string') {
        expressions.push({ expression: arm.when });
      }
    }
  }
  if (!nativeFlow) return expressions;
  // Walk values only: object keys are literals in the native engine.
  const visit = (value) => {
    if (typeof value === 'string') {
      for (let i = 0; i < value.length;) {
        if (value.startsWith('$${', i) || value.startsWith('\\${', i)) { i += 3; continue; }
        if (!value.startsWith('${', i)) { i++; continue; }
        const start = i;
        const begin = i + 2;
        let depth = 1;
        let quote = '';
        i = begin;
        for (; i < value.length; i++) {
          const ch = value[i];
          if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = '';
          } else if (ch === '"' || ch === "'") quote = ch;
          else if (ch === '{') depth++;
          else if (ch === '}' && --depth === 0) break;
        }
        expressions.push({ expression: value.slice(begin, i), malformed: depth !== 0, template: true, start, end: i + 1 });
        i++;
      }
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) visit(child);
    }
  };
  if (node?.type === 'task' || node?.type === 'sub-flow') visit(node.input);
  if (node?.type === 'map') visit(node.collection);
  if (node?.type === 'wait' && typeof node.duration === 'string' && node.duration.startsWith('${')) visit(node.duration);
  return expressions;
}

function error(code, nodeId, message, params) {
  return { code, nodeId, message, params };
}

// Approval forms and reminders. The limits are those of the native engine
// (packages/engine/src/graph/approval-form.ts and approval-notices.ts in gntik-ai/falcone-workflow).
const FIELD_KEYS = ['name', 'label', 'type', 'required', 'options', 'maxLength'];
const FIELD_TYPES = ['text', 'number', 'boolean', 'date', 'choice'];
const REMINDER_KEYS = ['to', 'subject', 'text', 'onStart', 'after', 'every', 'max'];
const MIN_REMINDER_MS = 300_000;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// NUL and unpaired surrogates cannot be stored by the engine.
const storable = (value) => typeof value === 'string' && !/[\u0000]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
// The address rule of the email step (apps/workflow-worker/src/activities/email-address.mjs).
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})*$`);
export const isReminderAddress = (value) => typeof value === 'string' && value.length <= 254
  && value.indexOf('@') <= 64 && ADDRESS.test(value) && !value.includes('${');
const HEADER_UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/;

// Returns [field, reason] pairs; never the value that was refused.
function formProblems(form) {
  if (!Array.isArray(form) || form.length < 1 || form.length > 20) return [['form', 'field_count']];
  const problems = [];
  const names = new Set();
  form.forEach((field, index) => {
    const path = `form/${index}`;
    if (!isPlainObject(field) || Object.keys(field).some((key) => !FIELD_KEYS.includes(key))) { problems.push([path, 'unknown_setting']); return; }
    if (!storable(field.name) || !field.name) problems.push([`${path}/name`, 'name']);
    else if (names.has(field.name)) problems.push([`${path}/name`, 'duplicate_name']);
    else names.add(field.name);
    if (!storable(field.label) || !field.label) problems.push([`${path}/label`, 'label']);
    if (!FIELD_TYPES.includes(field.type)) problems.push([`${path}/type`, 'type']);
    if (field.required !== undefined && typeof field.required !== 'boolean') problems.push([`${path}/required`, 'yes_or_no']);
    if (field.maxLength !== undefined && (field.type !== 'text' || !Number.isSafeInteger(field.maxLength) || field.maxLength < 1)) problems.push([`${path}/maxLength`, 'max_length']);
    if (field.type === 'choice') {
      if (!Array.isArray(field.options) || !field.options.length || field.options.length > 50
        || !field.options.every(storable) || new Set(field.options).size !== field.options.length) problems.push([`${path}/options`, 'options']);
    } else if (field.options !== undefined) problems.push([`${path}/options`, 'options_without_choice']);
  });
  return problems;
}

function reminderProblems(reminders, timeout) {
  if (!isPlainObject(reminders) || Object.keys(reminders).some((key) => !REMINDER_KEYS.includes(key))) return [['reminders', 'unknown_setting']];
  const problems = [];
  const add = (key, reason) => problems.push([`reminders/${key}`, reason]);
  const { to, subject, text, onStart, after, every, max } = reminders;
  if (!Array.isArray(to) || to.length < 1 || to.length > 10) add('to', 'recipient_count');
  else to.forEach((address, index) => { if (!isReminderAddress(address)) add(`to/${index}`, 'address'); });
  for (const [key, value, limit] of [['subject', subject, 250], ['text', text, 16000]]) {
    if (value === undefined) continue;
    if (!storable(value) || value.length > limit || (key === 'subject' && HEADER_UNSAFE.test(value))) add(key, key);
    else if (value.includes('${')) add(key, 'no_expression');
  }
  if (onStart !== undefined && typeof onStart !== 'boolean') add('onStart', 'yes_or_no');
  if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 10)) add('max', 'reminder_count');
  for (const [key, value] of [['after', after], ['every', every]]) {
    if (value !== undefined && !(nativeDurationMs(value) >= MIN_REMINDER_MS)) add(key, 'interval');
  }
  if (after === undefined && (every !== undefined || max !== undefined)) add('after', 'after_required');
  if (every !== undefined && (max ?? 1) <= 1) add('max', 'max_with_every');
  if (every === undefined && (max ?? 1) > 1) add('every', 'every_with_max');
  if (after !== undefined && timeout !== undefined && nativeDurationMs(after) >= nativeDurationMs(timeout)) add('after', 'after_timeout');
  return problems;
}

const APPROVAL_REASONS = {
  field_count: 'a form has 1 to 20 fields', unknown_setting: 'it has a setting that is not supported', name: 'the field needs a name',
  duplicate_name: 'another field has the same name', label: 'the field needs a label', type: 'the type is text, number, boolean, date or choice',
  yes_or_no: 'the value is true or false', max_length: 'maxLength is a positive whole number and applies to text fields only',
  options: 'a choice field needs 1 to 50 different options', options_without_choice: 'only a choice field has options',
  recipient_count: 'reminders have 1 to 10 addresses', address: 'this is not a plain email address', subject: 'the subject is one line of at most 250 characters',
  text: 'the text has at most 16000 characters', no_expression: 'expressions are not allowed here', reminder_count: 'max is a whole number from 1 to 10',
  interval: 'the duration must be ISO 8601 and at least 5 minutes', after_required: 'every and max need after', max_with_every: 'every needs max from 2 to 10',
  every_with_max: 'max above 1 needs every', after_timeout: 'after must be shorter than the time limit of the step',
};

/** Every error names the step and the field of an approval's form or reminders. */
export function validateApprovalExtensions(definition) {
  const errors = [];
  if (!Array.isArray(definition?.nodes)) return errors;
  definition.nodes.forEach((node, index) => {
    if (node?.type !== 'approval') return;
    const problems = [
      ...(node.form === undefined ? [] : formProblems(node.form)),
      ...(node.reminders === undefined ? [] : reminderProblems(node.reminders, node.timeout)),
    ];
    const stepName = String(node.name || node.id);
    for (const [path, reason] of problems) {
      // A form field is named by its own name where it has one.
      const name = path.startsWith('form/') ? node.form[Number(path.split('/')[1])]?.name : undefined;
      const field = path.replaceAll('/', '.');
      const label = typeof name === 'string' && name ? `${field} ("${name}")` : field;
      errors.push({
        code: 'APPROVAL_SETTINGS_INVALID', nodeId: node.id ?? null, path: `/nodes/${index}/${path}`,
        message: `Step "${stepName}", ${label}: ${APPROVAL_REASONS[reason]}.`,
        params: { nodeId: String(node.id), stepName, field: label, reason },
      });
    }
  });
  return errors;
}

/**
 * Run the full semantic rule set over a flow definition.
 *
 * @param {object} definition Parsed flow document (already structurally valid, ideally).
 * @param {object} [options]
 * @param {boolean} [options.nativeFlow=false] Check native task, wait, map and sub-flow templates.
 * @param {{ parse(expression: string): { ok: boolean } }} [options.expressionEngine]
 *        Expression engine for FLW-E005. Defaults to CEL (cel-js).
 * @param {(ref: { flowId: string, flowVersion: string }) => boolean} [options.resolveSubFlow]
 *        Resolver for FLW-E004. When omitted, FLW-E004 is not enforced.
 * @param {Iterable<string>} [options.taskTypeCatalog]
 *        Known task types for FLW-E006. When omitted, FLW-E006 is not enforced.
 * @returns {{ ok: boolean, errors: Array<{ code: string, nodeId: string|null, message: string, params?: object }> }}
 */
export function validateFlowDefinition(definition, options = {}) {
  const expressionEngine = options.expressionEngine ?? defaultExpressionEngine;
  const resolveSubFlow = options.resolveSubFlow ?? null;
  const taskTypeCatalog = options.taskTypeCatalog ? new Set(options.taskTypeCatalog) : null;

  const errors = [];

  if (!definition || typeof definition !== 'object' || !Array.isArray(definition.nodes)) {
    // Structural shape is the JSON Schema's responsibility; with nothing to inspect
    // the semantic layer has no rules to run.
    return { ok: true, errors };
  }

  const nodes = definition.nodes;

  errors.push(...validateApprovalExtensions(definition));

  // FLW-E001: unique node IDs.
  const seen = new Set();
  const duplicates = new Set();
  for (const node of [...nodes, ...nodes.filter(node => node?.type === 'map').map(node => node.body), ...(definition.onFailure ? [definition.onFailure] : [])]) {
    const id = node?.id;
    if (typeof id !== 'string') continue;
    if (seen.has(id)) {
      duplicates.add(id);
    }
    seen.add(id);
  }
  for (const id of duplicates) {
    errors.push(error('FLW-E001', id, `Duplicate node ID "${id}"; node IDs must be unique within the flow.`, { nodeId: id }));
  }

  const nodeById = new Map();
  for (const node of nodes) {
    if (typeof node?.id === 'string' && !nodeById.has(node.id)) {
      nodeById.set(node.id, node);
    }
  }

  // FLW-E003: every referenced edge target must exist.
  for (const node of nodes) {
    if (typeof node?.id !== 'string') continue;
    for (const { target } of outgoingEdges(node)) {
      if (!nodeById.has(target)) {
        errors.push(
          error('FLW-E003', node.id, `Node "${node.id}" references unknown node "${target}".`, { nodeId: node.id, target })
        );
      }
    }
  }

  // FLW-E002: graph must be acyclic. Only traverse edges to existing nodes so that a
  // dangling reference (E003) does not masquerade as a cycle.
  const cycleNodeId = detectCycle(nodes, nodeById);
  if (cycleNodeId) {
    errors.push(error('FLW-E002', cycleNodeId, `The node graph contains a cycle reachable from node "${cycleNodeId}".`, { nodeId: cycleNodeId }));
  }

  // FLW-E009: branch arity.
  for (const node of nodes) {
    if (node?.type !== 'branch') continue;
    const arms = Array.isArray(node.arms) ? node.arms : [];
    const hasDefault = typeof node.default === 'string' && node.default.length > 0;
    const sufficient = arms.length >= 2 || (arms.length >= 1 && hasDefault);
    if (!sufficient) {
      errors.push(
        error('FLW-E009', node.id ?? null, `Branch "${node.id}" needs at least two arms, or one arm plus a default edge.`, { nodeId: node.id })
      );
    }
  }

  // FLW-E005: expression strings must parse.
  for (const node of nodes) {
    for (const { expression, malformed, template } of collectExpressions(node, options.nativeFlow)) {
      const ok = !malformed && (!template || (expression.length > 0 && expression.length <= 4096)) && expressionEngine.parse(expression).ok
        && (!template || hasValidTemplateTokens(expression));
      if (!ok) {
        const engine = expressionEngine.name ?? 'configured';
        const stepName = findUnusableStepName(expression, nodeById.keys(), expressionEngine);
        const code = expression.replace(/"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?/g, '""');
        const propertyName = [...code.matchAll(/\.([A-Za-z_][\w]*)/g)]
          .map((match) => match[1]).find((name) => !expressionEngine.parse(`value.${name}`).ok);
        const hint = stepName ? ` The step name "${stepName}" cannot be used in expressions; rename the step.` : propertyName
          ? ` The name "${propertyName}" cannot be used in expressions; rename the step or the input, or access an output field as output["${propertyName}"].` : '';
        errors.push(
          error('FLW-E005', node?.id ?? null, `Expression "${expression}" ${malformed ? "is missing the closing '}' of its template" : `cannot be parsed by the ${engine} engine`}.${hint}`, { expression, engine, ...(malformed ? { reason: 'unclosedTemplate' } : {}), ...(stepName ? { stepName } : propertyName ? { propertyName } : {}) })
        );
      }
    }
  }

  // FLW-E006: taskType must be in the catalog (when a catalog is provided).
  if (taskTypeCatalog) {
    for (const node of nodes) {
      if (node?.type !== 'task') continue;
      if (typeof node.taskType === 'string' && !taskTypeCatalog.has(node.taskType)) {
        errors.push(
          error('FLW-E006', node.id ?? null, `Unknown task type "${node.taskType}"; it is not in the task-type catalog.`, { taskType: node.taskType })
        );
      }
    }
  }

  // FLW-E004: sub-flow references must resolve (when a resolver is provided).
  if (resolveSubFlow) {
    for (const node of nodes) {
      if (node?.type !== 'sub-flow') continue;
      const ref = { flowId: node.flowId, flowVersion: node.flowVersion };
      if (!resolveSubFlow(ref)) {
        errors.push(
          error('FLW-E004', node.id ?? null, `Sub-flow reference ${node.flowId}${node.flowVersion == null ? '' : `@${node.flowVersion}`} could not be resolved.`, { flowId: node.flowId, flowVersion: node.flowVersion })
        );
      }
    }
  }

  // FLW-E008: wait node duration must be a valid ISO 8601 duration.
  for (const node of nodes) {
    if (node?.type !== 'wait') continue;
    const templates = collectExpressions(node, options.nativeFlow);
    const singleTemplate = templates.length === 1 && !templates[0].malformed
      && templates[0].start === 0 && templates[0].end === node.duration.length;
    if (!singleTemplate && !isValidIso8601Duration(node.duration)) {
      errors.push(
        error('FLW-E008', node.id ?? null, `Duration "${node.duration}" of wait node "${node.id}" is not a valid ISO 8601 duration.`, { duration: node.duration, nodeId: node.id })
      );
    }
  }

  // FLW-E007: cron trigger schedule must be a valid POSIX cron expression.
  const triggers = Array.isArray(definition.triggers) ? definition.triggers : [];
  const webhookPaths = new Set();
  triggers.forEach((trigger, index) => {
    if (trigger?.kind === 'webhook') {
      const path = trigger.path ?? 'default';
      if (webhookPaths.has(path)) {
        errors.push(error('WEBHOOK_PATH_DUPLICATE', `triggers[${index}]`, 'Webhook trigger paths must be unique, including the default path.', { path }));
      }
      webhookPaths.add(path);
    }
    if (trigger?.kind !== 'cron') return;
    let cronError;
    if (!options.nativeFlow && trigger.options?.timezone !== undefined) cronError = 'options.timezone applies to native schedules only';
    if (options.nativeFlow) {
      try { parseFlowCron(trigger.schedule, trigger.options?.timezone ?? 'UTC'); if (options.nativeFlow) flowCatchupMs(trigger.options?.catchupWindow); } catch (error) { cronError = error.message; }
    }
    if (cronError || !isValidCronExpression(trigger.schedule)) {
      errors.push(
        error('FLW-E007', `triggers[${index}]`, cronError ?? `Cron schedule "${trigger.schedule}" is not a valid POSIX cron expression (5 or 6 fields).`, { schedule: trigger.schedule })
      );
    }
  });

  if (options.nativeFlow) {
    const limitError = (nodeId, path, message) => errors.push({ code: 'NATIVE_LIMIT_UNSUPPORTED', nodeId, path, message, params: { field: path.split('/').at(-1) } });
    if (definition.timeout !== undefined && !validNativeRunTimeout(definition.timeout)) {
      limitError(null, '/timeout', 'Run timeout must be an ISO 8601 duration of at most 30 days');
    }
    nodes.forEach((node, index) => {
      if (node?.type !== 'map') return;
      const path = `/nodes/${index}`;
      if (!Number.isInteger(node.maxItems) || node.maxItems < 1 || node.maxItems > 200) limitError(node.id, `${path}/maxItems`, 'Loops support 1 to 200 items');
      if (!Number.isInteger(node.maxConcurrency) || node.maxConcurrency < 1 || node.maxConcurrency > 10) limitError(node.id, `${path}/maxConcurrency`, 'Loops support 1 to 10 concurrent items');
      if (!['continue', 'fail-fast'].includes(node.failurePolicy?.mode) || Object.keys(node.failurePolicy ?? {}).some(key => key !== 'mode')) limitError(node.id, `${path}/failurePolicy`, 'Loops support only continue or fail-fast');
    });
  }

  // Nested tasks and references have the same semantic checks as top-level steps.
  const nested = nodes.filter(node => node?.type === 'map').map(node => node.body);
  if (definition.onFailure) nested.push(definition.onFailure);
  for (const node of nested) {
    if (!node) continue;
    errors.push(...validateFlowDefinition({ apiVersion: definition.apiVersion, nodes: [node] }, options).errors);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Depth-first cycle detection over the node graph. Returns the id of a node that is
 * part of (or leads into) a back-edge cycle, or null when the graph is acyclic.
 * Only edges to existing nodes are followed.
 */
function detectCycle(nodes, nodeById) {
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const color = new Map();
  for (const node of nodes) {
    if (typeof node?.id === 'string') color.set(node.id, WHITE);
  }

  let found = null;

  function visit(id) {
    if (found) return;
    color.set(id, GREY);
    const node = nodeById.get(id);
    for (const { target } of outgoingEdges(node)) {
      if (!nodeById.has(target)) continue;
      const targetColor = color.get(target);
      if (targetColor === GREY) {
        found = target;
        return;
      }
      if (targetColor === WHITE) {
        visit(target);
        if (found) return;
      }
    }
    color.set(id, BLACK);
  }

  for (const node of nodes) {
    if (typeof node?.id !== 'string') continue;
    if (color.get(node.id) === WHITE) {
      visit(node.id);
      if (found) break;
    }
  }

  return found;
}
