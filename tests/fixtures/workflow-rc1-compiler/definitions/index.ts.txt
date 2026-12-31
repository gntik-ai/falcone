import { validateGraph, GraphDefinitionError } from '../graph/validate.js';
import { MAX_SUB_FLOW_DEPTH, type ChildPlan, type Graph, type GraphPlan, type Node } from '../graph/types.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';

export interface DefinitionScope extends VerifiedScope { actorSubject: string }
type Input = { kind: 'literal'; value: unknown } | { kind: 'previous_output' };
interface Task { id: string; type: 'functions.invoke'; target: string; input: Input }
export interface PublishDefinitionRequest {
  flowRef: string; definitionVersion: string;
  definition: { apiVersion: 'v1.0'; sequence: Task[]; graph?: never } | { apiVersion: 'v1.0'; graph: Graph; sequence?: never; name?: string; description?: string };
}
export interface Publication extends PublishDefinitionRequest {
  definitionHash: string; compiledPlanHash: string;
  plan: GraphPlan | { interpreterVersion: 'alpha-sequence-v1'; nodes: { operationId: string; dependencies: string[]; type: 'functions.invoke'; target: string; input: Input }[] };
}
type Reason = 'unknown_plan' | 'sub_flow_recursion' | 'sub_flow_depth_exceeded' | 'identity_required' | 'invalid_request' | 'unsupported_version' | 'unsupported_node' | 'invalid_sequence' | 'immutable_version_conflict' | 'not_found';
export class DefinitionError extends Error {
  constructor(public readonly reason: Reason, public readonly node?: string) {
    super(node ? `${reason}: ${node}` : reason); this.name = 'DefinitionError';
  }
}
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
function keys(v: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(v).length === expected.length && expected.every(k => Object.hasOwn(v, k));
}
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new DefinitionError('invalid_request');
    return encoded;
  }
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new DefinitionError('invalid_request');
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k])).join(',') + '}';
}
export const digest = (v: unknown) => 'sha256:' + createHash('sha256').update(canonical(v)).digest('hex');
function identity(scope: unknown): asserts scope is DefinitionScope {
  if (!object(scope) || !keys(scope, ['tenantId', 'workspaceId', 'actorSubject']) || !text(scope.tenantId) || !text(scope.workspaceId) || !text(scope.actorSubject)) throw new DefinitionError('identity_required');
}
/** Pure compilation. Callers must authenticate the facade before supplying scope. */
export function compileDefinition(scope: DefinitionScope, request: unknown): Publication {
  identity(scope);
  if (!object(request)) throw new DefinitionError('invalid_request');
  const d = request.definition;
  if (object(d) && d.apiVersion !== undefined && d.apiVersion !== 'v1.0') throw new DefinitionError('unsupported_version');
  if (object(d) && Object.hasOwn(d, 'graph')) {
    if (!keys(request, ['flowRef', 'definitionVersion', 'definition']) || !text(request.flowRef) || !text(request.definitionVersion) || !(Object.keys(d).every(k => ['apiVersion','graph','name','description'].includes(k)) && Object.hasOwn(d, 'apiVersion') && (d.name === undefined || typeof d.name === 'string') && (d.description === undefined || typeof d.description === 'string')) || d.apiVersion !== 'v1.0' || Buffer.byteLength(canonical(d)) > 1024 * 1024) throw new DefinitionError('invalid_request');
    const copy = JSON.parse(canonical(request)) as PublishDefinitionRequest;
    try { validateGraph(d.graph); } catch (e) { if (e instanceof GraphDefinitionError) throw new DefinitionError('unsupported_node', e.node); throw e; }
    const plan: GraphPlan = { interpreterVersion: 'beta-graph-v1', graph: (copy.definition as { graph: Graph }).graph };
    const domain = { contractVersion: 'ctr-engine-definition-api/v1', tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: copy.flowRef, definitionVersion: copy.definitionVersion };
    return { ...copy, definitionHash: digest({ ...domain, definition: copy.definition }), compiledPlanHash: digest({ ...domain, plan }), plan };
  }
  if (object(d) && Array.isArray(d.sequence)) for (const n of d.sequence) {
    if (object(n) && n.type !== 'functions.invoke') throw new DefinitionError('unsupported_node', String(n.id ?? n.type));
  }
  if (!keys(request, ['flowRef', 'definitionVersion', 'definition']) || !text(request.flowRef) || !text(request.definitionVersion) ||
    !object(d) || !keys(d, ['apiVersion', 'sequence']) || d.apiVersion !== 'v1.0' || !Array.isArray(d.sequence) || !d.sequence.length) throw new DefinitionError('invalid_request');
  for (const n of d.sequence) {
    if (!object(n) || !keys(n, ['id', 'type', 'target', 'input']) || !text(n.id) || n.type !== 'functions.invoke' || !text(n.target) || !object(n.input) ||
      !(n.input.kind === 'literal' ? keys(n.input, ['kind', 'value']) : n.input.kind === 'previous_output' && keys(n.input, ['kind']))) throw new DefinitionError('invalid_request', object(n) ? String(n.id) : undefined);
  }
  // Snapshot JSON data before hashing or any asynchronous storage operation.
  const copy = JSON.parse(canonical(request)) as PublishDefinitionRequest;
  const tasks = copy.definition.sequence!;
  if (new Set(tasks.map(n => n.id)).size !== tasks.length || tasks[0]!.input.kind === 'previous_output') throw new DefinitionError('invalid_sequence');
  const plan: Publication['plan'] = { interpreterVersion: 'alpha-sequence-v1', nodes: tasks.map((n, i) => ({ operationId: n.id, dependencies: i ? [tasks[i - 1]!.id] : [], type: n.type, target: n.target, input: n.input })) };
  const domain = { contractVersion: 'ctr-engine-definition-api/v1', tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: copy.flowRef, definitionVersion: copy.definitionVersion };
  return { ...copy, definitionHash: digest({ ...domain, definition: copy.definition }), compiledPlanHash: digest({ ...domain, plan }), plan };
}
type Result = { status: 200 | 201; body: Publication } | { status: 400 | 401 | 404 | 409 | 422; body: { reason: Reason; node?: string } };
function refusal(error: unknown, includeNode = false): Result {
  if (!(error instanceof DefinitionError)) throw error;
  return { status: error.reason === 'identity_required' ? 401 : error.reason === 'invalid_request' ? 400 : error.reason === 'not_found' ? 404 : error.reason === 'immutable_version_conflict' ? 409 : 422, body: { reason: error.reason, ...(includeNode && error.node ? { node: error.node } : {}) } };
}
interface Stored { flow_id: string; hash: string; definition_version: string; interpreter_version: string; plan: Publication['plan']; publication: Publication }
function verify(scope: DefinitionScope, row: Stored): Publication {
  const p = row.publication;
  if (!p) throw new Error('Missing stored publication');
  if (p.plan.interpreterVersion === 'beta-graph-v1') {
    const domain = { contractVersion: 'ctr-engine-definition-api/v1', tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: p.flowRef, definitionVersion: p.definitionVersion };
    if (digest({ ...domain, definition: p.definition }) !== p.definitionHash || digest({ ...domain, plan: p.plan }) !== p.compiledPlanHash || row.flow_id !== p.flowRef || row.hash !== p.compiledPlanHash || row.definition_version !== p.definitionVersion || row.interpreter_version !== p.plan.interpreterVersion || canonical(row.plan) !== canonical(p.plan)) throw new Error('Corrupt stored publication');
    return p;
  }
  const expected = compileDefinition(scope, { flowRef: p.flowRef, definitionVersion: p.definitionVersion, definition: p.definition });
  if (canonical(expected) !== canonical(p) || row.flow_id !== p.flowRef || row.hash !== p.compiledPlanHash || row.definition_version !== p.definitionVersion || row.interpreter_version !== p.plan.interpreterVersion || canonical(row.plan) !== canonical(p.plan)) throw new Error('Corrupt stored publication');
  return p;
}
const subFlows = (graph: Graph) => graph.nodes.flatMap(node => {
  const step: Node = node.type === 'map' ? node.body : node;
  return step.type === 'sub-flow' ? [{ node: node.id, child: step }] : [];
});
/**
 * Walk the pinned children within the caller's scope. A plan elsewhere is unknown. The same flowRef in any
 * version may not contain itself, and no chain may go deeper than the limit.
 */
async function checkSubFlows(c: pg.PoolClient, scope: DefinitionScope, flowRef: string, graph: Graph) {
  interface Below { flows: Set<string>; height: number }
  const seen = new Map<string, Below>();
  const inspect = async (child: ChildPlan & { input?: unknown }, node: string, level: number): Promise<Below> => {
    const row = (await c.query<{ definition_version: string; plan: Publication['plan'] }>(
      'SELECT definition_version,plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND hash=$4', [scope.tenantId, scope.workspaceId, child.flowRef, child.compiledPlanHash])).rows[0];
    if (!row) throw new DefinitionError('unknown_plan', node);
    if (row.definition_version !== child.definitionVersion) throw new DefinitionError('unsupported_version', node);
    // A sequence definition accepts no run input.
    if (!('graph' in row.plan) && child.input !== undefined && Object.keys(child.input as object).length) throw new DefinitionError('unsupported_node', node);
    const known = seen.get(child.compiledPlanHash);
    if (known) return known;
    const below: Below = { flows: new Set([child.flowRef]), height: 1 };
    if ('graph' in row.plan) for (const next of subFlows(row.plan.graph)) {
      if (level >= MAX_SUB_FLOW_DEPTH) throw new DefinitionError('sub_flow_depth_exceeded', node);
      const nested = await inspect(next.child, node, level + 1);
      if (nested.flows.has(child.flowRef)) throw new DefinitionError('sub_flow_recursion', node);
      for (const flow of nested.flows) below.flows.add(flow);
      below.height = Math.max(below.height, nested.height + 1);
    }
    seen.set(child.compiledPlanHash, below);
    return below;
  };
  for (const { node, child } of subFlows(graph)) {
    const below = await inspect(child, node, 1);
    if (below.flows.has(flowRef)) throw new DefinitionError('sub_flow_recursion', node);
    if (below.height > MAX_SUB_FLOW_DEPTH) throw new DefinitionError('sub_flow_depth_exceeded', node);
  }
}
export async function publishDefinition(pool: pg.Pool, scope: DefinitionScope, request: unknown): Promise<Result> {
  let next: Publication;
  try { next = compileDefinition(scope, request); } catch (e) { return refusal(e, object(request) && object(request.definition) && Object.hasOwn(request.definition, 'graph')); }
  return transaction(pool, scope, async c => {
    const key = [scope.tenantId, scope.workspaceId, next.flowRef, next.definitionVersion];
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(key)]);
    const prior = await c.query<Stored>('SELECT * FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND definition_version=$4', key);
    if (prior.rows[0]) {
      const p = verify(scope, prior.rows[0]);
      return canonical(p) === canonical(next) ? { status: 200, body: p } : { status: 409, body: { reason: 'immutable_version_conflict' } };
    }
    if ('graph' in next.plan) {
      try { await checkSubFlows(c, scope, next.flowRef, next.plan.graph); } catch (e) { return refusal(e, true); }
    }
    await c.query('INSERT INTO pinned_plans (tenant_id,workspace_id,flow_id,hash,definition_version,interpreter_version,plan,publication) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [scope.tenantId, scope.workspaceId, next.flowRef, next.compiledPlanHash, next.definitionVersion, next.plan.interpreterVersion, JSON.stringify(next.plan), JSON.stringify(next)]);
    return { status: 201, body: next };
  });
}
export async function getDefinition(pool: pg.Pool, scope: DefinitionScope, request: unknown): Promise<Result> {
  try {
    identity(scope);
    if (!object(request) || !keys(request, ['flowRef', 'compiledPlanHash']) || !text(request.flowRef) || typeof request.compiledPlanHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(request.compiledPlanHash)) throw new DefinitionError('invalid_request');
  } catch (e) { return refusal(e); }
  const r = request as { flowRef: string; compiledPlanHash: string };
  return transaction(pool, scope, async c => {
    const result = await c.query<Stored>('SELECT * FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND hash=$4', [scope.tenantId, scope.workspaceId, r.flowRef, r.compiledPlanHash]);
    return result.rows[0] ? { status: 200, body: verify(scope, result.rows[0]) } : { status: 404, body: { reason: 'not_found' } };
  });
}
