import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { transaction, type VerifiedScope } from '../persistence/index.js';
import { applyTransition } from '../transitions/index.js';

export interface StartRunRequest {
  idempotencyKey: string; flowRef: string; definitionVersion: string; compiledPlanHash: string;
  labels?: Record<string, string>;
  attributes?: Record<string, { type: 'string' | 'number' | 'boolean' | 'datetime'; value: string | number | boolean }>;
}
/** Published, trusted interpreter data for the alpha task sequence. */
export interface PlanNode {
  operationId: string; dependencies: string[];
  input?: { kind: 'literal'; value: unknown } | { kind: 'previous_output' };
}
export interface PinnedPlan { nodes: PlanNode[] }
export interface RunView {
  runId: string; acceptance: 'accepted';
  executionStatus: 'pending' | 'running' | 'waiting' | 'terminal';
  terminalOutcome: 'none' | 'succeeded' | 'failed' | 'cancelled' | 'terminated';
  output?: unknown;
  error?: unknown;
}
export type StartResult = { status: 200 | 201; body: { runId: string; acceptance: 'accepted' } }
  | { status: 409; body: { reason: 'idempotency_conflict' } }
  | { status: 422; body: { reason: 'unknown_plan' | 'unsupported_version' } };

export async function startRun(pool: pg.Pool, scope: VerifiedScope, input: StartRunRequest): Promise<StartResult> {
  // Copy only contract fields. Scope is exclusively supplied by the authenticated facade.
  const request = JSON.stringify({ idempotencyKey: input.idempotencyKey, flowRef: input.flowRef,
    definitionVersion: input.definitionVersion, compiledPlanHash: input.compiledPlanHash,
    ...(input.labels === undefined ? {} : { labels: input.labels }),
    ...(input.attributes === undefined ? {} : { attributes: input.attributes }) });
  return transaction(pool, scope, async client => {
    const key = [scope.tenantId, scope.workspaceId, input.flowRef, input.idempotencyKey];
    // Serialize the entire scoped key before looking up or creating any rows.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(key)]);
    const existing = await client.query<{ run_id: string; same: boolean }>(
      'SELECT run_id, request=$5::jsonb AS same FROM start_idempotency WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND key=$4', [...key, request]);
    if (existing.rows[0]) return existing.rows[0].same
      ? { status: 200, body: { runId: existing.rows[0].run_id, acceptance: 'accepted' } }
      : { status: 409, body: { reason: 'idempotency_conflict' } };
    const resolved = await client.query<{ definition_version: string; interpreter_version: string; plan: PinnedPlan }>(
      'SELECT definition_version, interpreter_version, plan FROM pinned_plans WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND hash=$4',
      [scope.tenantId, scope.workspaceId, input.flowRef, input.compiledPlanHash]);
    const plan = resolved.rows[0];
    if (!plan) return { status: 422, body: { reason: 'unknown_plan' } };
    if (plan.definition_version !== input.definitionVersion) return { status: 422, body: { reason: 'unsupported_version' } };
    // Alpha supports a single ordered sequence only. Refuse unsupported graphs.
    if (!plan.plan.nodes.length || new Set(plan.plan.nodes.map(n => n.operationId)).size !== plan.plan.nodes.length ||
      plan.plan.nodes.some((node, i) => i === 0 ? node.dependencies.length !== 0 :
        node.dependencies.length !== 1 || node.dependencies[0] !== plan.plan.nodes[i - 1]!.operationId))
      return { status: 422, body: { reason: 'unsupported_version' } };
    const runId = randomUUID();
    const state: RunView = { runId, acceptance: 'accepted', executionStatus: 'pending', terminalOutcome: 'none' };
    await client.query('INSERT INTO runs (tenant_id,workspace_id,id,root_id,state,plan_hash,interpreter_version) VALUES ($1,$2,$3,$3,$4,$5,$6)',
      [scope.tenantId, scope.workspaceId, runId, JSON.stringify(state), input.compiledPlanHash, plan.interpreter_version]);
    await client.query('INSERT INTO start_idempotency (tenant_id,workspace_id,flow_id,key,run_id,request) VALUES ($1,$2,$3,$4,$5,$6)', [...key, runId, request]);
    await applyTransition(client, scope, { runId, expectedRevision: 0n, state,
      events: [{ kind: 'run.started', flowRef: input.flowRef }],
      tasks: plan.plan.nodes.filter(node => node.dependencies.length === 0).map(node => ({ operationId: node.operationId, occurrence: { status: 'ready', input: node.input?.kind === 'literal' ? node.input.value : null, remaining: plan.plan.nodes.slice(1) } })),
      timers: [], outbox: [], audit: [{ id: randomUUID(), payload: { kind: 'run.started' } }] },
    { async append(_client, _scope, _runId, records) {
      if (records.length) throw new Error('Run start does not publish outbox records');
    } });
    return { status: 201, body: { runId, acceptance: 'accepted' } };
  });
}

export async function getRun(pool: pg.Pool, scope: VerifiedScope, runId: string): Promise<
  { status: 200; body: RunView } | { status: 404; body: { reason: 'not_found' } }> {
  return transaction(pool, scope, async client => {
    const result = await client.query<{ state: RunView }>('SELECT state FROM runs WHERE tenant_id=$1 AND workspace_id=$2 AND id=$3', [scope.tenantId, scope.workspaceId, runId]);
    return result.rows[0] ? { status: 200, body: result.rows[0].state } : { status: 404, body: { reason: 'not_found' } };
  });
}

export * from './completion.js';
