import { duration, MAX_DURATION_MS } from './duration.js';
import { validateRetryPolicy } from './retry.js';
import { checkExpression, checkTemplates } from './expressions.js';
import { TASK_TYPES, type Graph, type InputField, type Node } from './types.js';
export class GraphDefinitionError extends Error { constructor(readonly node: string) { super('unsupported_node'); } }
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const only = (v: Record<string, unknown>, fields: string[]) => Object.keys(v).every(k => fields.includes(k));
export function inputType(value: unknown, field: InputField): boolean {
  return field.type === 'array' ? Array.isArray(value) : field.type === 'object' ? object(value) : field.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === field.type;
}
export function validateGraph(raw: unknown): Graph {
  const fail = (id: unknown): never => { throw new GraphDefinitionError(String(id ?? 'graph')); };
  if (!object(raw) || !only(raw, ['inputs', 'nodes', 'name', 'description', 'timeout', 'onFailure']) || !Array.isArray(raw.nodes) || !raw.nodes.length || raw.nodes.length > 200) fail('graph');
  const graph = raw as unknown as Graph;
  if ((graph.name !== undefined && typeof graph.name !== 'string') || (graph.description !== undefined && typeof graph.description !== 'string')) fail('graph');
  if (graph.inputs !== undefined) {
    if (!object(graph.inputs)) fail('inputs');
    for (const [name, field] of Object.entries(graph.inputs)) {
      if (!object(field) || !only(field, ['type', 'required', 'default', 'description']) || !['string','number','boolean','object','array'].includes(field.type) || (field.description !== undefined && typeof field.description !== 'string') || (field.required !== undefined && typeof field.required !== 'boolean') || (Object.hasOwn(field, 'default') && !inputType(field.default, field))) fail(name);
    }
  }
  try { if (graph.timeout !== undefined) duration(graph.timeout, MAX_DURATION_MS); } catch { fail('timeout'); }
  if (graph.onFailure !== undefined) {
    const handler = graph.onFailure;
    if (!object(handler) || handler.type !== 'task' || handler.next !== undefined || graph.nodes.some(n => object(n) && n.id === handler.id)) fail('onFailure');
    validateGraph({nodes:[handler]});
  }
  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (!object(node) || !text(node.id) || ids.has(node.id)) fail(object(node) ? node.id : 'graph');
    ids.add(node.id);
    const shared = ['id', 'type', 'name', 'description'];
    if ((node.name !== undefined && typeof node.name !== 'string') || (node.description !== undefined && typeof node.description !== 'string')) fail(node.id);
    const chain = (n: { next?: string }) => n.next === undefined || text(n.next);
    switch (node.type) {
      case 'task':
        if (!only(node, [...shared, 'taskType', 'input', 'retryPolicy', 'next']) || !TASK_TYPES.includes(node.taskType) || !chain(node)) fail(node.id);
        if (node.taskType !== 'functions.invoke' && node.input !== undefined && (!object(node.input) || Buffer.byteLength(JSON.stringify(node.input)) > 1024 * 1024)) fail(node.id);
        try { if (node.retryPolicy !== undefined) validateRetryPolicy(node.retryPolicy); checkTemplates(node.input); } catch { fail(node.id); } break;
      case 'sub-flow':
        if (!only(node as unknown as Record<string, unknown>, [...shared, 'flowRef', 'definitionVersion', 'compiledPlanHash', 'input', 'next']) || !chain(node) || !text(node.flowRef) || !text(node.definitionVersion) || !text(node.compiledPlanHash) || !/^sha256:[a-f0-9]{64}$/.test(node.compiledPlanHash) || (node.input !== undefined && (!object(node.input) || Buffer.byteLength(JSON.stringify(node.input)) > 256 * 1024))) fail(node.id);
        try { checkTemplates(node.input); } catch { fail(node.id); }
        break;
      case 'map':
        if (!only(node, [...shared, 'collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body', 'next']) || !chain(node) || !text(node.collection) || !Number.isInteger(node.maxItems) || node.maxItems < 1 || node.maxItems > 200 || !Number.isInteger(node.maxConcurrency) || node.maxConcurrency < 1 || node.maxConcurrency > 10 || !object(node.failurePolicy) || !only(node.failurePolicy, ['mode']) || !['fail-fast', 'continue'].includes(node.failurePolicy.mode) || !object(node.body) || !['task', 'sub-flow'].includes(node.body.type) || node.body.next !== undefined) fail(node.id);
        try { checkExpression(node.collection.startsWith('${') ? node.collection.slice(2, -1) : node.collection); validateGraph({ nodes: [node.body] }); } catch { fail(node.id); }
        break;
      case 'approval':
        if (!only(node, [...shared, 'next', 'timeout', 'onTimeout']) || !chain(node) || (node.onTimeout !== undefined && !['fail','reject'].includes(node.onTimeout))) fail(node.id);
        try { if (node.timeout !== undefined) duration(node.timeout); } catch { fail(node.id); }
        break;
      case 'wait':
        if (!only(node, [...shared, 'duration', 'next']) || !text(node.duration) || !chain(node)) fail(node.id);
        try { if (node.duration.startsWith('${') && node.duration.endsWith('}')) checkTemplates(node.duration); else duration(node.duration, MAX_DURATION_MS); } catch { fail(node.id); }
        break;
      case 'sequence': case 'parallel': {
        const children = node.type === 'sequence' ? node.steps : node.branches;
        if (!only(node, [...shared, node.type === 'sequence' ? 'steps' : 'branches', 'next']) || !Array.isArray(children) || !children.length || !children.every(text) || !chain(node) || (node.type === 'parallel' && children.length > 32)) fail(node.id);
        break;
      }
      case 'branch':
        if (!only(node, [...shared, 'arms', 'default']) || !Array.isArray(node.arms) || (node.default !== undefined && !text(node.default))) fail(node.id);
        for (const arm of node.arms) {
          if (!object(arm) || !only(arm, ['when','next']) || !text(arm.when) || !text(arm.next)) fail(node.id);
          try { checkExpression(arm.when.startsWith('${') ? arm.when.slice(2, -1) : arm.when); } catch { fail(node.id); }
        } break;
      default: fail((node as Node).id);
    }
  }
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const cache = new Map<string, Set<string>>();
  const reached = new Set<string>(); const active = new Set<string>();
  // Each walk models a complete chain. Alternatives may overlap; concurrent branch chains may not.
  const walk = (id: string, owner: string): Set<string> => {
    if (!byId.has(id)) fail(owner);
    if (active.has(id)) fail(id);
    if (cache.has(id)) return cache.get(id)!;
    active.add(id); reached.add(id);
    const node = byId.get(id)!; const result = new Set([id]);
    const append = (child: Set<string>, disjoint: boolean) => { for (const key of child) { if (disjoint && result.has(key)) fail(key); result.add(key); } };
    if (node.type === 'sequence') for (const child of node.steps) append(walk(child, id), false);
    if (node.type === 'parallel') for (const child of node.branches) append(walk(child, id), true);
    if (node.type === 'branch') for (const child of [...node.arms.map(a => a.next), ...(node.default ? [node.default] : [])]) append(walk(child, id), false);
    if ('next' in node && node.next) append(walk(node.next, id), false);
    active.delete(id); cache.set(id, result); return result;
  };
  walk(graph.nodes[0]!.id, graph.nodes[0]!.id);
  for (const n of graph.nodes) if (!reached.has(n.id)) fail(n.id);
  return graph;
}
export function runInput(graph: Graph, raw: unknown): { input: Record<string, unknown> } | { field: string } {
  if (raw !== undefined && (!object(raw) || Buffer.byteLength(JSON.stringify(raw)) > 256 * 1024)) return { field: 'input' };
  const input = { ...(raw as Record<string, unknown> | undefined ?? {}) };
  for (const name of Object.keys(input)) if (!Object.hasOwn(graph.inputs ?? {}, name)) return { field: name };
  for (const [name, field] of Object.entries(graph.inputs ?? {})) {
    if (!Object.hasOwn(input, name) && Object.hasOwn(field, 'default')) Object.defineProperty(input, name, { value: structuredClone(field.default), enumerable: true, writable: true, configurable: true });
    if (!Object.hasOwn(input, name)) { if (field.required) return { field: name }; }
    else if (!inputType(input[name], field)) return { field: name };
  }
  if (Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) return { field: 'input' };
  return { input };
}
