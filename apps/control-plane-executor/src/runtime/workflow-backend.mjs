import { configureFlowRunMetrics, recordFlowRunStarted, recordFlowRunEnded, recordFlowStartRejected, recordFlowEngineResponse, flowStartRejectionReason } from './metrics-registry.mjs';
import { ensureFlowEventChainSchema } from './flow-event-delivery.mjs';
import { nativeLoopProgress } from './native-loop-progress.mjs';
import { nativeContinuationPreview } from './native-continuation-preview.mjs';
import { nativeNodes, nativeRunStatus, nativeOperationNodeId } from './native-run-observability.mjs';
import { translateNativeDefinition } from './native-flow-definition.mjs';
import { httpIdempotencyContext } from '../../../../packages/internal-contracts/src/http-idempotency.mjs';
import { sign, randomUUID, createHash, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { createNativeCohort } from './flow-native-cohort.mjs';
import { createFlowStore, buildWorkflowId } from './flow-executor.mjs';

// Additive beta copy (run input, invalid_input) of the pinned alpha2 schema; see docs/contracts/workflow/upstream-additive/PROVENANCE.json.
const schema = JSON.parse(readFileSync(new URL('../../../../docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json', import.meta.url)));
const deadlineSchema = JSON.parse(readFileSync(new URL('../../../../docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-controls-v1/schema.json', import.meta.url)));
const MAX_HISTORY_ENGINE_PAGES = 10;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_COMMENT_CHARACTERS = 1000;
const MAX_VALUES_BYTES = 64 * 1024;
// The engine's closed list of reasons for a refused form value.
const VALUE_REASONS = new Set(['required', 'unknown_field', 'invalid_type', 'invalid_date', 'invalid_choice', 'too_long', 'invalid_text', 'too_large', 'expected_object', 'no_form']);
// Every reason or code a refusal of the engine may carry; see tests/support/workflow-engine-errors.mjs.
const ENGINE_REFUSALS = new Set(['invalid_request', 'identity_required', 'not_found', 'unknown_plan', 'unsupported_version', 'invalid_input', 'start_expired',
  'attributes_limit_exceeded', 'idempotency_conflict', 'commit_not_performed', 'read_unavailable', 'unsupported_node', 'invalid_sequence', 'invalid_value',
  'immutable_version_conflict', 'already_terminal', 'rerun_unavailable', 'run_not_failed', 'child_run', 'state_unavailable', 'start_request_unavailable', 'unsupported_plan', 'outcome_unknown', 'already_decided', 'not_waiting', 'invalid_values', 'internal_error']);
const ajv = new Ajv({ strict: false });
ajv.addFormat('date-time', value => !Number.isNaN(Date.parse(value)));
ajv.addSchema(schema);
ajv.addSchema(deadlineSchema);
// Keep this reader when rolling back continuation writes: stored continued runs remain valid.
function readCompatibleRunView(value) {
  // Additive run ancestry, timing and continuation fields leave the alpha base unchanged.
  const { parentRunId, rootRunId, parentNodeId, flowRef, definitionVersion, startedAt, finishedAt, closedAt, onFailure, rerunOf, resumedFrom, ...base } = value;
  if ([parentRunId, rootRunId, parentNodeId, flowRef, definitionVersion, startedAt, finishedAt, closedAt, rerunOf].some(field => field != null && typeof field !== 'string')) {
    throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend RunView');
  }
  if (resumedFrom !== undefined && (!Array.isArray(resumedFrom) || resumedFrom.some(id => typeof id !== 'string' || !id))) {
    throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend RunView');
  }
  return base;
}
const validate = (name, value) => {
  if (name === 'RunView' && value && typeof value === 'object') value = readCompatibleRunView(value);
  if (!ajv.getSchema(`${name.startsWith('Deadline') ? deadlineSchema.$id : schema.$id}#/definitions/${name}`)(value)) {
    throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', `Invalid workflow backend ${name}`);
  }
};
const failure = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const unavailable = () => failure(503, 'WORKFLOW_BACKEND_UNAVAILABLE', 'Recorded workflow backend is temporarily unavailable.');
const nativeChecked = new Set(['get_definition', 'create_definition', 'update_definition', 'validate', 'publish_version']);
const lifecycle = new Set(['start_execution', 'get_execution', 'list_executions', 'cancel_execution', 'terminate_execution', 'retry_execution', 'send_signal']);

const historyStartTypes = { manual: 'manual', schedule: 'cron', webhook: 'webhook', event: 'platform_event' };
function validHistoryDate(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/i.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day, hour, minute, second, , offsetHour = '0', offsetMinute = '0'] = match;
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return calendar.getUTCDate() === Number(day) && Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60 && Number(offsetHour) < 24 && Number(offsetMinute) < 60;
}
function validateHistoryFilters(params) {
  if (params.version !== undefined && (!/^[1-9]\d*$/.test(String(params.version)) || !Number.isSafeInteger(Number(params.version)))) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid version');
  if (params.startedBy !== undefined && !Object.hasOwn(historyStartTypes, params.startedBy)) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid start type');
  for (const name of ['startedAfter', 'startedBefore']) {
    if (params[name] !== undefined && !validHistoryDate(params[name])) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid RFC 3339 date');
  }
  if (params.startedAfter && params.startedBefore && Date.parse(params.startedAfter) > Date.parse(params.startedBefore)) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid time range');
}

/**
 * @typedef {Object} WorkflowBackend
 * @property {Function} start Start a run with verified params and executor-owned services.
 * @property {Function} get Read an authorized run's public status.
 * @property {Function} execute Dispatch other operations, including unsupported native operations.
 *
 * Each method takes (params, temporalDispatch, services) and returns the public flow result.
 * Temporal dispatch receives the original params without translation. Services are executor-owned
 * admission and credential hooks; adapters never accept scope or plan hashes from request bodies.
 */
export function createTemporalWorkflowBackend() {
  const execute = (params, temporalDispatch) => {
    if (params.operation === 'retry_execution' && params.from !== undefined) throw failure(400, 'RUN_CONTINUATION_UNSUPPORTED', 'This workflow engine does not support continuation. Run again from the beginning explicitly.');
    if (params.operation === 'list_executions' && ['version', 'startedBy', 'startedAfter', 'startedBefore'].some(name => params[name] !== undefined)) {
      validateHistoryFilters(params);
      const terms = [params.query];
      if (params.version !== undefined) terms.push(`flowVersion = '${params.version}'`);
      if (params.startedBy) terms.push(`triggerType = '${historyStartTypes[params.startedBy]}'`);
      if (params.startedAfter) terms.push(`StartTime >= '${params.startedAfter}'`);
      if (params.startedBefore) terms.push(`StartTime <= '${params.startedBefore}'`);
      params = { ...params, query: terms.filter(Boolean).join(' AND ') || undefined };
    }
    return temporalDispatch(params);
  };
  return { execute, start: execute, get: execute };
}

// The reason is one of a closed list: a refused value is never repeated.
const invalidValues = (field, reason) => Object.assign(failure(422, 'APPROVAL_VALUES_INVALID', `Invalid approval value for "${field}": ${reason}`), { field, reason });

// A waiting form reaches the run view only through the approval policy of someone who may decide.
const withoutForm = ({ form: _form, ...node }) => node;
const withoutForms = definition => definition?.nodes?.some(node => node.form !== undefined)
  ? { ...definition, nodes: definition.nodes.map(withoutForm) }
  : definition;

// Public answer for the engine's decision route. The run is already known to be the caller's, so
// the engine's 404 means the named node is not one that can wait.
function decisionReceipt(status, data, sentValues) {
  if (status === 200 && typeof data?.approved === 'boolean' && typeof data.decidedAt === 'string') return data;
  if (status === 422 && data?.reason === 'invalid_values' && typeof data.field === 'string' && VALUE_REASONS.has(data.detail)) throw invalidValues(data.field, data.detail);
  // Everything else was checked here, so an engine that knows no values is what refuses the request.
  if (status === 400 && sentValues) throw failure(422, 'APPROVAL_VALUES_UNSUPPORTED', 'The workflow engine refused the approval values. It may be older than approval forms; ask an administrator to update it.');
  if (status === 400) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid workflow request');
  if (status === 409 && data?.reason === 'already_decided') {
    const { decidedBy = null, decidedAt } = data;
    throw Object.assign(failure(409, 'ALREADY_DECIDED', `Already decided by ${decidedBy ?? 'the time limit'} at ${decidedAt}`), { decidedBy, decidedAt });
  }
  if (status === 404 || (status === 409 && data?.reason === 'not_waiting')) throw failure(409, 'NOT_WAITING', 'This step is not waiting for a decision');
  throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response');
}

/** Native run adapter for accepted immutable published definitions. */
export function createNativeWorkflowBackend({ baseUrl, issuer, audience, caller, keyId, privateKey, plans = [], fetchImpl = fetch, now = Date.now, runStore = new Map(), logger = console } = {}) {
  const endpoint = new URL(baseUrl);
  if (endpoint.username || endpoint.password || !['http:', 'https:'].includes(endpoint.protocol)) throw new Error('Invalid native workflow URL');
  if (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('Native workflow identity requires TLS');
  if (!Array.isArray(plans)) throw new Error('Native workflow plans must be an array');
  const bindings = new Set();
  for (const plan of plans) {
    if (![plan.tenantId, plan.workspaceId, plan.flowId].every(value => typeof value === 'string' && value.length > 0) || !Number.isInteger(plan.version) || plan.version < 1) throw new Error('Invalid native workflow plan binding');
    validate('StartRunRequest', { idempotencyKey: 'configuration', flowRef: plan.flowRef ?? plan.flowId, definitionVersion: String(plan.version), compiledPlanHash: plan.compiledPlanHash });
    const binding = JSON.stringify([plan.tenantId, plan.workspaceId, plan.flowId, plan.version]);
    if (bindings.has(binding)) throw new Error('Duplicate native workflow plan binding');
    bindings.add(binding);
  }
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Native workflow identity requires Ed25519');
  for (const value of [issuer, audience, caller, keyId]) if (!value) throw new Error('Missing native workflow identity configuration');
  // Deployed mappings use the metadata database; standalone tests use a Map.
  // Missing mappings fail closed and never fall back to Temporal.
  const runs = runStore;
  const owns = async (params) => {
    const row = await runs.get(params.executionId);
    return row && row.tenantId === params.identity.tenantId && row.workspaceId === params.identity.workspaceId && row.flowId === params.flowId ? row : null;
  };
  async function request(method, path, identity, body, definition = false, resource = null, signal) {
    const { tenantId, workspaceId, actorId } = identity;
    if (!tenantId || !workspaceId || !actorId) throw failure(401, 'UNAUTHENTICATED', 'Missing verified workflow identity');
    const iat = Math.floor(now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: keyId })}.${encode({ iss: issuer, aud: audience, sub: caller, tenantId, workspaceId, actorSubject: actorId, iat, nbf: iat, exp: iat + 60 })}`;
    const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString('base64url')}`;
    let response, data;
    try {
      response = await fetchImpl(new URL(path, endpoint), { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(resource === 'events' ? 25000 : 10000), headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      recordFlowEngineResponse(true);
      data = await response.json();
    } catch {
      if (!response && !signal?.aborted) recordFlowEngineResponse(false);
      throw unavailable();
    }
    // A refusal or failure this version does not know must not be read by its status alone, and its text
    // stays private. A server failure that names no reason remains unavailability.
    const refusal = data?.reason ?? data?.code;
    if (response.status >= 400 && refusal !== undefined && !ENGINE_REFUSALS.has(refusal)) {
      throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response');
    }
    if (definition) {
      const extended = body?.definition?.graph?.nodes?.some(node => node.type === 'approval' && (node.form !== undefined || node.notices !== undefined));
      const older = extended ? '. The workflow engine may be older than approval forms and reminders; ask an administrator to update it.' : '';
      if (response.status === 422) throw failure(422, 'NATIVE_DEFINITION_REJECTED', `Unsupported node: ${data.node ?? data.unsupportedNode ?? data.nodeId ?? 'unknown'}${typeof data.reason === 'string' ? ` (${data.reason})` : ''}${older}`);
      if (response.status === 400 && extended) throw failure(422, 'NATIVE_DEFINITION_REJECTED', `The definition was refused${older}`);
      if (![200, 201].includes(response.status)) throw unavailable();
      return data;
    }
    if (response.status >= 500) throw unavailable();
    if (resource === 'decision') return decisionReceipt(response.status, data, body?.values !== undefined);
    if (resource === 'rerun' && response.status === 400 && body?.from === 'failed') throw failure(400, 'RUN_CONTINUATION_UNSUPPORTED', 'The workflow engine refused continuation. Run again from the beginning explicitly or ask an administrator to update the engine.');
    if (resource === 'rerun' && response.status === 409) {
      const refusals = {
        run_not_failed: ['RUN_NOT_FAILED', 'Only a failed run can continue from the failed step.'],
        child_run: ['RUN_IS_CHILD', 'Continue the parent run instead of this child run.'],
        state_unavailable: ['RUN_NOT_RESUMABLE', 'The saved state needed to continue this run is no longer available.'],
        start_request_unavailable: ['RUN_NOT_RESUMABLE', 'The saved start request needed to continue this run is no longer available.'],
        unsupported_plan: ['RUN_NOT_RESUMABLE', 'The saved plan for this run no longer supports continuation.'],
        outcome_unknown: ['RUN_OUTCOME_UNKNOWN', 'Some steps may already have taken effect. Confirm whether to repeat them.'],
        idempotency_conflict: ['WORKFLOW_START_CONFLICT', 'Workflow start conflict'],
      };
      if (refusals[refusal]) {
        if (refusal === 'outcome_unknown' && (!Array.isArray(data.stepIds) || data.stepIds.some(id => typeof id !== 'string' || !id))) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response');
        throw Object.assign(failure(409, ...refusals[refusal]), refusal === 'outcome_unknown' ? { stepIds: data.stepIds } : {});
      }
    }
    if (resource && response.status === 400) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid workflow request');
    if (resource && response.status === 404) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
    if (resource === 'cancel' && response.status === 409) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
    if (resource && response.status === 409) throw failure(409, 'WORKFLOW_RERUN_UNAVAILABLE', 'Execution cannot be run again');
    if (resource && [200, 201].includes(response.status)) {
      const valid = resource === 'events'
        ? Array.isArray(data?.events) && Number.isSafeInteger(data.nextAfter) && data.nextAfter >= 0 && typeof data.terminal === 'boolean'
          && data.events.every((event, index) => event && Number.isSafeInteger(event.sequence) && event.sequence > 0 && event.sequence <= data.nextAfter && (index === 0 || event.sequence > data.events[index - 1].sequence))
        : resource === 'nodes' ? Array.isArray(data?.nodes) && data.nodes.every(node => node && typeof node.nodeId === 'string' && typeof node.status === 'string')
          : resource === 'list' ? Array.isArray(data?.runs) && data.runs.every(run => run && typeof run.runId === 'string') && (data.nextCursor === undefined || typeof data.nextCursor === 'string')
            : typeof data?.runId === 'string';
      if (resource === 'rerun' && data?.resumedFrom !== undefined && (!Array.isArray(data.resumedFrom) || data.resumedFrom.some(id => typeof id !== 'string' || !id))) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response');
      if (!valid) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend response');
      return data;
    }
    if (response.status === 404) {
      validate('RunNotFound', data);
      throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
    }
    if (response.status === 409) {
      validate('IdempotencyConflict', data);
      throw failure(409, 'WORKFLOW_START_CONFLICT', 'Workflow start conflict');
    }
    if ([401, 403].includes(response.status) && method === 'POST' && path === '/runs' && body?.startBefore) throw failure(response.status, 'WORKFLOW_START_FORBIDDEN', 'Workflow engine refused the caller');
    if (response.status === 400) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Workflow engine refused the start request');
    if (response.status === 422) {
      if (data?.reason === 'start_expired') {
        validate('DeadlineStartRejection', data);
        throw failure(422, 'START_EXPIRED', 'Scheduled start expired');
      }
      if (data?.reason === 'invalid_input') {
        validate('StartRejection', data);
        throw failure(422, 'INVALID_INPUT', `Invalid run input${data.field ? `: ${data.field}` : ''}`);
      }
      // The pinned attribute limit refusal names itself with `code`, not `reason`.
      validate(data?.code === 'attributes_limit_exceeded' ? 'AttributesLimitExceeded' : 'StartRejection', data);
      throw Object.assign(failure(422, 'WORKFLOW_START_REJECTED', 'Workflow start rejected'), { reason: data.reason ?? data.code });
    }
    if (!(method === 'POST' ? [200, 201] : [200]).includes(response.status)) throw unavailable();
    validate(method === 'POST' ? 'RunReceipt' : 'RunView', data);
    return data;
  }
  // The decider is the verified caller, never the request body. The key is derived from the
  // decision itself, so the engine answers a repeat like the first and refuses any other.
  async function decide({ identity, flowId, executionId, signalName, payload, authorization }, row, services) {
    const nodeId = signalName === 'human-approval' ? payload?.nodeId : signalName;
    const approved = payload?.approved;
    const comment = payload?.comment;
    if (typeof nodeId !== 'string' || !nodeId || typeof approved !== 'boolean'
      || (comment !== undefined && (typeof comment !== 'string' || comment.includes('\u0000') || [...comment].length > MAX_COMMENT_CHARACTERS))) {
      throw failure(400, 'INVALID_WORKFLOW_REQUEST', `A decision needs a node, approved (true or false) and an optional comment of at most ${MAX_COMMENT_CHARACTERS} characters`);
    }
    if (!services?.authorizeNativeApproval) throw unavailable();
    const policy = await services.authorizeNativeApproval({ identity, flowId, flowVersion: row.version, nodeId, authorization });
    // Values are looked at only once the caller is known to be allowed to decide.
    const values = payload?.values;
    if (values !== undefined) {
      if (values === null || typeof values !== 'object' || Array.isArray(values)) throw invalidValues('values', 'expected_object');
      if (Buffer.byteLength(JSON.stringify(values)) > MAX_VALUES_BYTES) throw invalidValues('values', 'too_large');
    }
    const release = await services?.reserveNativeSignal?.({ identity });
    let receipt;
    try {
      const answers = values === undefined ? [] : [Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1))];
      const idempotencyKey = createHash('sha256').update(JSON.stringify([identity.actorId, approved, comment ?? null, ...answers])).digest('hex');
      receipt = await request('POST', `/runs/${encodeURIComponent(row.runId)}/nodes/${encodeURIComponent(nodeId)}/decision`, identity,
        { idempotencyKey, approved, ...(comment === undefined ? {} : { comment }), ...(values === undefined ? {} : { values }), decidedBy: identity.actorId }, false, 'decision');
    } catch (error) {
      release?.();
      throw error;
    }
    // A repeat carries the same event id, so audit consumers count the decision once.
    const hex = createHash('sha256').update(JSON.stringify([row.runId, nodeId, receipt.decidedAt])).digest('hex');
    const eventId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    await services?.acceptNativeDecision?.({ identity, flowId, executionId, flowVersion: row.version, nodeId, approved: receipt.approved, eventId, matchedApprover: policy?.matchedApprover, valuesGiven: Object.keys(receipt.values ?? {}).length > 0 });
    return { executionId, workflowId: executionId, signal: signalName, delivered: true };
  }
  async function finishRun(executionId, row, view) {
    if (runs instanceof Map) {
      const current = runs.get(executionId);
      if (!current || current.finishedAt) return;
      current.finishedAt = new Date(now()).toISOString();
      if (!row.parentExecutionId) recordFlowRunEnded(view.terminalOutcome);
    } else if (await runs.finish(executionId, row)) {
      if (!row.parentExecutionId) recordFlowRunEnded(view.terminalOutcome);
    }
  }
  const backend = {
    async reconcile() {
      for (const row of await runs.unfinished?.() ?? []) {
        try {
          const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, {
            tenantId: row.tenantId, workspaceId: row.workspaceId, actorId: caller,
          });
          if (view.runId === row.runId && view.executionStatus === 'terminal') await finishRun(row.executionId, row, view);
        } catch { /* A refused or unavailable run must not block other scopes. */ }
      }
    },
    owns,
    async isRecorded(executionId) { return Boolean(await runs.get(executionId)); },
    async authorize(params) {
      const row = await owns(params);
      if (!row) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
      return row;
    },
    async usage(identity) {
      const mappings = runs instanceof Map ? [...runs.values()] : await runs.list(identity);
      const usage = { starts: 0, running: 0 };
      if (!mappings.some(row => row.tenantId === identity.tenantId && row.workspaceId === identity.workspaceId)) return usage;
      // The authenticated engine listing is workspace-scoped and includes engine-created children.
      async function scan(status, visit) {
        let cursor;
        do {
          const query = new URLSearchParams({ limit: '200', ...(status ? { status } : {}), ...(cursor ? { cursor } : {}) });
          const page = await request('GET', `/runs?${query}`, identity, undefined, false, 'list');
          if (visit(page.runs) === false) break;
          if (cursor && cursor === page.nextCursor) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Non advancing workflow cursor');
          cursor = page.nextCursor;
        } while (cursor);
      }
      await scan(null, views => {
        for (const view of views) {
          if (Date.parse(view.startedAt) <= now() - 60_000) return false;
          if (Date.parse(view.startedAt) > now() - 60_000) usage.starts++;
        }
      });
      const running = new Set();
      for (const status of ['pending', 'running', 'waiting']) await scan(status, views => {
        for (const view of views) if (nativeRunStatus(view) === 'Running') running.add(view.runId);
      });
      usage.running = running.size;
      return usage;
    },
    async status(params, signal) {
      const row = await backend.authorize(params);
      const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, params.identity, undefined, false, null, signal);
      if (view.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      return nativeRunStatus(view);
    },
    async nodes(params, signal) {
      const row = await backend.authorize(params);
      const page = await request('GET', `/runs/${encodeURIComponent(row.runId)}/nodes`, params.identity, undefined, false, 'nodes', signal);
      if (page.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      return page.nodes;
    },
    async events(params, { after = 0, wait = 0, signal } = {}) {
      const row = await backend.authorize(params);
      return request('GET', `/runs/${encodeURIComponent(row.runId)}/events?after=${after}&limit=500&wait=${wait}&include=data`, params.identity, undefined, false, 'events', signal);
    },
    async list(params, recorded) {
      const owned = new Map();
      const mappings = runs instanceof Map ? [...runs].map(([executionId, row]) => ({ ...row, executionId })) : await runs.list(params.identity, params.flowId);
      const allowed = new Set(recorded.map(row => row.executionId));
      for (const row of mappings) if (allowed.has(row.executionId) && row.tenantId === params.identity.tenantId && row.workspaceId === params.identity.workspaceId && row.flowId === params.flowId) owned.set(row.runId, row);
      const items = [];
      const size = params.page?.size ?? 50;
      if (!Number.isInteger(size) || size < 1 || size > 200) throw failure(400, 'INVALID_PAGE_SIZE', 'Page size must be between 1 and 200');
      if (params.triggerType && !['manual', 'cron', 'webhook', 'platform_event', 'unknown'].includes(params.triggerType)) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Unknown trigger type');
      if (params.query !== undefined) throw failure(400, 'NATIVE_QUERY_UNSUPPORTED', 'Unsupported native history filter');
      validateHistoryFilters(params);
      const statuses = { completed: 'succeeded', failed: 'failed', canceled: 'cancelled', cancelled: 'cancelled', running: 'running', terminated: 'terminated' };
      const statusName = params.status?.toLowerCase();
      const statusFilter = Object.hasOwn(statuses, statusName) ? statuses[statusName] : undefined;
      if (params.status && !statusFilter) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Unsupported native run status');
      if (!owned.size) return { items: [] };
      const flowRefs = new Set([...owned.values()].map(row => row.flowRef ?? plans.find(plan => plan.flowId === params.flowId && plan.tenantId === params.identity.tenantId && plan.workspaceId === params.identity.workspaceId && String(plan.version) === String(row.version))?.flowRef ?? params.flowId));
      let cursor = params.page?.after;
      // Public Running includes pending and waiting; the engine filters one exact state.
      const engineStatus = statusFilter === 'running' ? undefined : statusFilter;
      // Preserve engine page boundaries so filtering cannot skip rows or replay a changing page.
      let reads = 0;
      do {
        const query = new URLSearchParams({ limit: String(size - items.length), ...(params.startedAfter ? { startedAfter: params.startedAfter } : {}), ...(params.startedBefore ? { startedBefore: params.startedBefore } : {}), ...(flowRefs.size === 1 ? { flowRef: [...flowRefs][0] } : {}), ...(engineStatus ? { status: engineStatus } : {}), ...(cursor ? { cursor } : {}) });
        const page = await request('GET', `/runs?${query}`, params.identity, undefined, false, 'list');
        for (const view of page.runs) {
          const row = owned.get(view.runId);
          if (!row || (params.triggerType && params.triggerType !== (row.triggerType ?? 'unknown'))) continue;
          if (params.startedBy && row.triggerType !== historyStartTypes[params.startedBy]) continue;
          if (params.version !== undefined && String(row.version) !== String(params.version)) continue;
          const status = nativeRunStatus(view);
          if (statusFilter && statusFilter !== ({ Completed: 'succeeded', Failed: 'failed', Cancelled: 'cancelled', Running: 'running', Terminated: 'terminated' }[status])) continue;
          items.push({ executionId: row.executionId, workflowId: row.executionId, runId: row.runId, version: String(row.version), triggerType: row.triggerType ?? 'unknown', ...(row.startedActor ? { startedActor: row.startedActor } : {}), status,
            startedAt: view.startedAt ?? null, closedAt: view.finishedAt ?? null });
        }
        if (cursor && page.nextCursor === cursor) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Non advancing workflow cursor');
        cursor = page.nextCursor;
      } while (cursor && items.length < size && ++reads < MAX_HISTORY_ENGINE_PAGES);
      return { items, ...(cursor ? { nextPageToken: cursor } : {}) };
    },
    async acceptDefinition(identity, body) { return request('POST', '/definitions', identity, translateNativeDefinition(body), true); },
    async prepareStart(params, services) {
      const { identity, flowId } = params;
        let input = params.input;
        if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES)) throw failure(422, 'INVALID_INPUT', 'Invalid run input: input');
        const prepared = await services.prepareNativeStart({ ...params, input, nativeUsage: () => backend.usage(identity) });
        // Alpha-sequence plans (old form) take no input: the engine answers 400 to any input, even {}.
        // An empty input is the same as none; a non-empty one is the caller's error, not an outage.
        let legacy = false;
        try { legacy = !translateNativeDefinition({ flowId, version: prepared.version, definition: prepared.definition }).definition.graph; } catch { /* not translatable: leave as is */ }
        if (legacy && input !== undefined) {
          if (Object.keys(input).length) throw failure(422, 'INVALID_INPUT', 'Invalid run input: input');
          input = undefined;
        }
        let plan = services.nativePlan ?? plans.find(p => p.tenantId === identity.tenantId && p.workspaceId === identity.workspaceId && p.flowId === flowId && String(p.version) === String(prepared.version));
        // Direct admission belongs to this start and never publishes cohort membership.
        if (services.admitPublishedVersion && (!services.nativePlan || String(plan.version) !== String(prepared.version))) {
          const accepted = await backend.acceptDefinition(identity, { tenantId: identity.tenantId,
            workspaceId: identity.workspaceId, flowId, version: prepared.version, definition: prepared.definition });
          plan = { version: prepared.version, flowRef: accepted?.flowRef ?? flowId, compiledPlanHash: accepted?.compiledPlanHash };
          if (!/^sha256:[a-f0-9]{64}$/.test(plan.compiledPlanHash ?? '')) throw failure(502, 'INVALID_NATIVE_PLAN', 'Definition API returned an invalid compiled plan');
          services.nativeAdmission = true;
        }
        if (plan && String(plan.version) !== String(prepared.version)) throw failure(422, 'WORKFLOW_START_REJECTED', `Flow version ${prepared.version} has not been accepted into the native cohort; re-admit this published version with the cohort operator command before starting`);
        if (!plan) throw failure(422, 'WORKFLOW_START_REJECTED', 'No native plan published for this flow version');
        // A caller's keyed HTTP start repeats the same engine key, so a lost answer cannot start a second run.
        // An unkeyed start gets a fresh key and is never resent.
        const requestKey = params.operation === 'start_execution' && !params.triggerType ? httpIdempotencyContext.getStore()?.requestKey : undefined;
        const body = { idempotencyKey: requestKey ? `falcone-http:${requestKey}` : randomUUID(), flowRef: plan.flowRef ?? flowId, definitionVersion: String(prepared.version), compiledPlanHash: plan.compiledPlanHash, ...(input === undefined ? {} : { input }) };
        validate('StartRunRequest', body);
        // Definition outages must not leave a new unbound credential on every preparation attempt.
        if (['cron', 'webhook', 'platform_event'].includes(params.triggerType) && !prepared.credential && services.prepareNativeCredential) prepared.credential = await services.prepareNativeCredential(prepared);
        return { ...prepared, identity, flowId, startedActor: params.startedActor ?? identity.actorId, definition: undefined, credential: prepared.credential ? { row: { ref_hash: prepared.credential.row.ref_hash } } : undefined, triggerType: params.triggerType ?? 'manual', body };
    },
    async sendStart(prepared) {
      validate(Object.hasOwn(prepared.body, 'startBefore') ? 'DeadlineStartRequest' : 'StartRunRequest', prepared.body);
      try { return await request('POST', '/runs', prepared.identity, prepared.body); }
      catch (error) {
        // Scheduled refusals are counted once when the occurrence is settled.
        if (!['cron', 'platform_event'].includes(prepared.triggerType)) recordFlowStartRejected(prepared.triggerType,
          flowStartRejectionReason(error));
        throw error;
      }
    },
    async recordStart(prepared, receipt) {
      const row = { tenantId: prepared.identity.tenantId, workspaceId: prepared.identity.workspaceId,
        flowId: prepared.flowId, version: prepared.version, runId: receipt.runId,
        startedActor: prepared.startedActor ?? prepared.identity.actorId, triggerType: prepared.triggerType, flowRef: prepared.body.flowRef, input: prepared.body.input ?? null };
      if (runs instanceof Map && runs.has(prepared.workflowId)) return;
      const inserted = await runs.set(prepared.workflowId, row, { replay: ['webhook', 'platform_event'].includes(prepared.triggerType) || Boolean(prepared.body.startBefore) });
      if (inserted !== false) recordFlowRunStarted(prepared.triggerType);
    },
    async confirmedStartTime(prepared, receipt) {
      const view = await request('GET', `/runs/${encodeURIComponent(receipt.runId)}`, prepared.identity, undefined, false, 'status');
      if (view.runId !== receipt.runId || !Number.isFinite(Date.parse(view.startedAt))) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Engine start time is unavailable');
      return view.startedAt;
    },
    async scheduledStatus(prepared, receipt) {
      let view;
      try { view = await request('GET', `/runs/${encodeURIComponent(receipt.runId)}`, prepared.identity); }
      catch (error) { if (error.statusCode === 404) return 'Missing'; throw error; }
      return nativeRunStatus(view);
    },
    async scheduledCancel(prepared, receipt) {
      return request('POST', `/runs/${encodeURIComponent(receipt.runId)}/cancel`, prepared.identity,
        { idempotencyKey: `cancel:${prepared.body.idempotencyKey}` }, false, 'cancel');
    },
    async execute(params, _temporalDispatch, services) {
      const { identity, flowId, operation } = params;
      if (operation === 'start_execution') {
        const prepared = await backend.prepareStart(params, services);
        const receipt = await backend.sendStart(prepared);
        await backend.recordStart(prepared, receipt);
        await services.acceptNativeStart(prepared, receipt.runId);
        return { executionId: prepared.workflowId, workflowId: prepared.workflowId, runId: receipt.runId, version: prepared.version, status: 'Running' };
      }
      if (operation === 'list_executions') {
        const recorded = runs instanceof Map ? [...runs.keys()].map(executionId => ({ executionId })) : await runs.list(identity, flowId);
        return backend.list(params, recorded);
      }
      const row = await owns(params);
      if (!row) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
      if (operation === 'terminate_execution') throw failure(400, 'NATIVE_TERMINATE_UNSUPPORTED', 'Terminating a native run is not supported; cancel the run instead');
      if (operation === 'cancel_execution') {
        await request('POST', `/runs/${encodeURIComponent(row.runId)}/cancel`, identity, { idempotencyKey: randomUUID() }, false, 'cancel');
        await services.acceptNativeCancel?.(params);
        return { executionId: params.executionId, workflowId: params.executionId, status: 'Cancelling' };
      }
      if (operation === 'send_signal') return decide(params, row, services);
      if (operation === 'retry_execution') {
        if ((params.from !== undefined && params.from !== 'failed') || (params.repeatUnknown !== undefined && (params.from !== 'failed' || typeof params.repeatUnknown !== 'boolean'))) throw failure(400, 'INVALID_WORKFLOW_REQUEST', 'Invalid continuation options');
        const requestKey = httpIdempotencyContext.getStore()?.requestKey;
        const body = { idempotencyKey: requestKey ? `falcone-http:${requestKey}` : randomUUID(), ...(params.from === 'failed' ? { from: 'failed', repeatUnknown: params.repeatUnknown ?? false } : {}) };
        let prepared, receipt;
        try {
          prepared = await services.prepareNativeStart({ ...params, version: row.version, nativeUsage: () => backend.usage(identity) });
          const reservation = httpIdempotencyContext.getStore();
          if (reservation) reservation.retryEngineContacted = true;
          receipt = await request('POST', `/runs/${encodeURIComponent(row.runId)}/rerun`, identity, body, false, 'rerun');
          if (params.from === 'failed' && (receipt.rerunOf !== row.runId || receipt.acceptance !== 'accepted' || !Array.isArray(receipt.resumedFrom))) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid workflow backend continuation receipt');
        } catch (error) {
          recordFlowStartRejected('retry', flowStartRejectionReason(error));
          throw error;
        }
        await runs.copyEventChain?.(row, receipt.runId);
        await runs.set(prepared.workflowId, { tenantId: row.tenantId, workspaceId: row.workspaceId, flowId: row.flowId, version: row.version, input: row.input, flowRef: row.flowRef, triggerType: 'manual', startedActor: identity.actorId, runId: receipt.runId, ...(params.from === 'failed' ? { continuedFrom: params.executionId } : {}) });
        recordFlowRunStarted('retry');
        await services.acceptNativeStart(prepared, receipt.runId);
        return { executionId: prepared.workflowId, workflowId: prepared.workflowId, runId: receipt.runId, version: row.version, status: 'Running', retriedFrom: params.executionId, ...(params.from === 'failed' ? { continued: true, resumedFrom: receipt.resumedFrom } : {}) };
      }
      if (operation !== 'get_execution') throw failure(400, 'UNSUPPORTED_OPERATION', 'Native workflow operation is not supported');
      const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, identity);
      if (view.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      if (view.executionStatus === 'terminal' && !row.finishedAt) {
        try { await finishRun(params.executionId, row, view); } catch { /* Routing cleanup must not fail a status read. */ }
      }
      const status = nativeRunStatus(view);
      const nodePage = await request('GET', `/runs/${encodeURIComponent(row.runId)}/nodes?include=data`, identity, undefined, false, 'nodes');
      if (nodePage.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      const events = [];
      let after = 0;
      for (;;) {
        const page = await backend.events(params, { after });
        events.push(...page.events);
        if (page.events.length < 500) break;
        if (page.nextAfter <= after) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Non advancing workflow sequence');
        after = page.nextAfter;
      }
      const nodes = nativeNodes(nodePage.nodes, events, view.error);
      const definition = await services?.nativeDefinition?.({ identity, flowId, version: row.version });
      // Item events use engine-owned occurrence ids even before a continuation exposes item nodes.
      const definitions = [...(definition?.nodes ?? []), ...(definition?.onFailure ? [definition.onFailure] : [])];
      const loopChildren = [...nodePage.nodes];
      const loopOccurrences = new Map();
      for (const step of definitions.filter(step => step.type === 'map')) {
        for (let index = 0; index < Math.min(step.maxItems ?? 200, 200); index++) {
          let id = JSON.stringify(['map', step.id, index]);
          while (definitions.some(step => step.id === id)) id = JSON.stringify([id]);
          loopOccurrences.set(id, { parentNodeId: step.id, itemIndex: index, engineItem: true });
          const item = nodePage.nodes.find(node => node.nodeId === id);
          if (item) loopChildren.push({ ...item, parentNodeId: step.id, itemIndex: index });
        }
      }
      const loopEvents = events.map(event => loopOccurrences.has(event.nodeId) ? { ...event, ...loopOccurrences.get(event.nodeId) } : event);
      for (const node of nodes) {
        const step = definition?.nodes?.find(step => step.id === node.nodeId);
        // #487 marks a caught failure with an explicit failed node.ended event.
        // Run timeout, cancellation and uncaught failures do not carry that marker.
        const ended = events.findLast(event => event.kind === 'node.ended' && event.nodeId === node.nodeId && !Number.isInteger(event.itemIndex));
        if (node.status === 'failed' && step?.onError && ended?.outcome === 'failed' && ended.error) node.handledNext = step.onError.next;
        // Names and labels for the recorded answers.
        if (node.decision?.values && step?.form) node.decision.fields = step.form.map(({ name, label, type }) => ({ name, label, type }));
        if (step?.type === 'map') node.loop = nativeLoopProgress(node, loopEvents, loopChildren);
        const reference = step?.type === 'sub-flow' ? step : step?.body?.type === 'sub-flow' ? step.body : null;
        if (!reference || node.reused) continue;
        const engineChildren = nodePage.nodes.flatMap(item => (Array.isArray(item.children) ? item.children : []).filter(child => typeof child.runId === 'string').map(child => ({ nodeId: item.nodeId, parentNodeId: item.nodeId, itemIndex: child.index, childRunId: child.runId, reused: item.reused })));
        const candidates = [...loopChildren, ...events, ...engineChildren].filter(item => typeof item.childRunId === 'string'
          && (step.type === 'map' ? (item.parentNodeId ?? item.nodeId) === node.nodeId && Number.isInteger(item.itemIndex) && item.itemIndex >= 0 && item.itemIndex < 200 : item.nodeId === node.nodeId));
        const children = new Map(candidates.map(item => [step.type === 'map' ? item.itemIndex : null, item]));
        const pending = [...children];
        const loadChild = async ([itemIndex, candidate]) => {
          // Reused children retain their original parent; no inherited link is inferred.
          if (candidate.reused || node.loop?.items.some(item => item.index === itemIndex && item.reused)) return;
          const childRunId = candidate.childRunId;
          const executionId = buildWorkflowId(identity.tenantId, identity.workspaceId, reference.flowId, `native-child-${childRunId}`);
          const mapped = await runs.get(executionId);
          const parentExecutionId = params.executionId;
          const parentRunId = row.runId;
          const belongsToParent = mapped?.parentExecutionId === parentExecutionId && mapped.tenantId === row.tenantId && mapped.workspaceId === row.workspaceId && mapped.runId === childRunId && mapped.flowId === reference.flowId && Number(mapped.version) === Number(reference.flowVersion);
          let child = candidate;
          // Child visibility and availability must never prevent reading the parent.
          if (!belongsToParent) {
            try { child = await request('GET', `/runs/${encodeURIComponent(childRunId)}`, identity); }
            catch { return; }
          }
          if (!belongsToParent && (child.runId !== childRunId || (child.parentRunId != null && child.parentRunId !== parentRunId) || (child.flowRef != null && child.flowRef !== reference.flowId) || (child.definitionVersion != null && String(child.definitionVersion) !== String(reference.flowVersion)))) {
            throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Invalid child run relationship');
          }
          if (!mapped) await runs.set(executionId, { tenantId: row.tenantId, workspaceId: row.workspaceId,
            flowId: reference.flowId, flowRef: reference.flowId, version: Number(reference.flowVersion), runId: childRunId, parentExecutionId }, { replay: true });
          const link = { flowId: reference.flowId, executionId };
          if (itemIndex === null) node.childRun = link;
          else {
            let item = node.loop.items.find(item => item.index === itemIndex);
            if (!item) {
              item = { index: itemIndex, status: child.executionStatus === 'terminal' ? child.terminalOutcome === 'succeeded' ? 'completed' : 'failed' : child.executionStatus === 'pending' ? 'scheduled' : 'started', result: child.output ?? null, error: child.error ?? null };
              node.loop.items.push(item);
              node.loop.items.sort((a, b) => a.index - b.index);
            }
            item.childRun = link;
          }
        };
        await Promise.all(Array.from({ length: Math.min(5, pending.length) }, async () => {
          while (pending.length) await loadChild(pending.shift());
        }));
      }
      let parentRun;
      if (row.parentExecutionId) {
        const parent = await runs.get(row.parentExecutionId);
        if (parent && parent.tenantId === identity.tenantId && parent.workspaceId === identity.workspaceId) parentRun = { flowId: parent.flowId, executionId: row.parentExecutionId };
      }
      for (const node of nodes) if (node.status === 'waiting-approval' && services?.describeNativeApproval) {
        node.approvalPolicy = await services.describeNativeApproval({ identity, flowId, flowVersion: row.version, nodeId: node.nodeId, authorization: params.authorization });
      }
      let calls = [];
      if (nodes.some(node => node.operationId || node.attempts.length)) {
        try { calls = await runs.functionCalls?.(identity, row.runId) ?? []; }
        catch (error) { logger.warn?.('[workflow-backend] Function call links unavailable', { code: error?.code }); }
      }
      const nodeIds = new Set(nodes.map(node => node.nodeId));
      for (const node of nodes) {
        const call = calls.find(call => node.operationId ? call.operationId === node.operationId
          : (nodeIds.has(call.operationId) ? call.operationId : nativeOperationNodeId(call.operationId)) === node.nodeId);
        if (call) node.functionCall = { resourceId: call.resourceId, activationId: call.activationId };
      }
      const handler = definition?.onFailure ? nodes.find(node => node.nodeId === definition.onFailure.id) : null;
      const onFailure = view.onFailure ?? (handler && ['completed', 'failed'].includes(handler.status)
        ? { status: handler.status, result: handler.output, error: handler.error ?? null } : undefined);
      const hasControls = Boolean(Array.isArray(view.resumedFrom) || row.parentExecutionId || (definition && (definition.timeout || definition.onFailure || definition.nodes?.some(step => (['map', 'sub-flow'].includes(step.type) || step.onError)))));
      const error = view.error && typeof view.error === 'object' && typeof view.error.code === 'string'
        ? { ...(hasControls ? view.error : {}), code: view.error.code, nodeId: typeof view.error.nodeId === 'string' ? view.error.nodeId : null } : null;
      const time = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
      const related = runs instanceof Map ? [...runs].map(([executionId, record]) => ({ ...record, executionId })) : await runs.related?.(identity, row.flowId, view.rerunOf, params.executionId) ?? [];
      const scoped = related.filter(record => record.tenantId === row.tenantId && record.workspaceId === row.workspaceId && record.flowId === row.flowId);
      const source = Array.isArray(view.resumedFrom) ? scoped.find(record => record.runId === view.rerunOf) : null;
      const continuations = scoped.filter(record => record.continuedFrom === params.executionId).map(record => record.executionId);
      return { executionId: params.executionId, workflowId: params.executionId, status, triggerType: row.triggerType ?? 'unknown', version: String(row.version), startedAt: time(view.startedAt) ?? time(events.find(event => event.kind === 'run.started')?.at), closedAt: time(view.closedAt) ?? (view.executionStatus === 'terminal' ? time(events.at(-1)?.at) : null),
        ...(status === 'Failed' && definition && nodePage.nodes.length ? { continuationPreview: nativeContinuationPreview(definition, nodePage.nodes, nodes) } : {}),
        ...(source ? { continuedFrom: source.executionId } : {}), ...(Array.isArray(view.resumedFrom) ? { resumedFrom: view.resumedFrom } : {}), ...(continuations.length ? { continuations } : {}),
        input: row.input ?? null, result: view.terminalOutcome === 'succeeded' ? view.output ?? null : null, ...(error ? { error } : {}), ...(onFailure !== undefined ? { onFailure } : {}), ...(parentRun ? { parentRun } : {}), ...(hasControls ? { definition: withoutForms(definition) } : {}), events: [], nodes };
    }
  };
  const prepareStart = backend.prepareStart;
  backend.prepareStart = async (params, services) => {
    try { return await prepareStart(params, services); }
    catch (error) {
      if (!['cron', 'platform_event'].includes(params.triggerType)) recordFlowStartRejected(params.triggerType ?? 'manual',
        flowStartRejectionReason(error));
      throw error;
    }
  };
  backend.start = backend.execute;
  backend.get = backend.execute;
  return backend;
}

export function createWorkflowBackend({ nativeAlpha = false, temporalAvailable = true, native, cohort = () => false, locator = createBackendLocator() } = {}) {
  const temporal = createTemporalWorkflowBackend();
  const backend = {
    async hasActiveExecutions({ identity, flowId }) {
      if (!native) {
        if (nativeAlpha && !temporalAvailable) throw unavailable();
        return false;
      }
      const rows = await locator.list(identity, flowId);
      let after;
      do {
        const page = await native.list({ identity, flowId, status: 'Running', page: { size: 200, ...(after ? { after } : {}) } }, rows);
        if (page.items.length) return true;
        after = page.nextPageToken;
      } while (after);
      return false;
    },
    async execute(params, dispatch, services) {
      // Definition reads and writes learn whether the flow would run natively for editor and server validation.
      if (nativeAlpha && nativeChecked.has(params.operation)) {
        const flowId = params.flowId ?? params.body?.flow_id ?? params.body?.flowId;
        if (!temporalAvailable || await cohort(params.identity, flowId)) return dispatch(params, { nativeFlow: true, acceptNativeDefinition: native?.acceptDefinition });
      }
      // The task-type list names no flow: it is narrowed only when there is no other engine to run one.
      if (params.operation === 'list_task_types' && nativeAlpha && !temporalAvailable) return dispatch(params, { nativeFlow: true });
      if (!lifecycle.has(params.operation)) return temporal.execute(params, dispatch);
      const starting = params.operation === 'start_execution';
      const recorded = params.executionId ? await locator.get(params.identity, params.executionId) : null;
      const membership = starting && nativeAlpha ? await cohort(params.identity, params.flowId) : false;
      const automaticAdmission = nativeAlpha && !temporalAvailable;
      const selected = starting ? Boolean(membership) || automaticAdmission
        : params.operation === 'list_executions' ? (params.backend === 'native' || (!params.backend && !temporalAvailable)) : recorded?.backend === 'native' || Boolean(params.executionId && await native?.isRecorded?.(params.executionId));
      if (selected && !native) throw unavailable();
      // Without Temporal, a run that neither the locator nor the native store holds exists nowhere.
      if (!temporalAvailable && !starting && params.executionId && !selected && !recorded) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
      if (params.operation === 'list_executions' && selected) {
        const rows = await locator.list(params.identity, params.flowId);
        return native.list(params, rows);
      }
      const method = starting ? 'start' : params.operation === 'get_execution' ? 'get' : 'execute';
      const startServices = starting ? { ...services, ...(typeof membership === 'object' && membership ? { nativePlan: membership } : {}), admitPublishedVersion: automaticAdmission } : services;
      let result;
      try {
        result = await (selected ? native : temporal)[method](params, dispatch, startServices);
      } catch (error) {
        if (error.code === 'APPROVER_IDENTITY_UNAVAILABLE_RETRY') throw error;
        if (error.statusCode === 503 || error.code === 'TEMPORAL_UNAVAILABLE') throw unavailable();
        throw error;
      }
      if (starting || (selected && params.operation === 'retry_execution')) await locator.record(params.identity, result.executionId, {
        backend: selected ? 'native' : 'temporal', flowId: params.flowId, result, cohortVersion: startServices?.nativeAdmission ? null : membership?.cohortVersion ?? null,
      });
      return result;
    }
  };
  backend.start = backend.execute;
  backend.get = backend.execute;
  backend.prepareWebhookStart = async (params, services) => {
    const membership = await cohort(params.identity, params.flowId);
    if (nativeAlpha && (!temporalAvailable || membership)) {
      if (!native) throw unavailable();
      return native.prepareStart(params, { ...services, nativePlan: membership || undefined, admitPublishedVersion: !temporalAvailable });
    }
    if (!temporalAvailable) throw unavailable();
    return services.prepareTemporalWebhookStart(params);
  };
  backend.sendWebhookStart = (prepared, temporalStart) => prepared.backend === 'temporal'
    ? temporalStart({ identity: prepared.identity, flowId: prepared.flowId, version: prepared.version,
      input: prepared.body.input, triggerType: 'webhook', workflowIdOverride: prepared.workflowIdOverride })
    : native.sendStart(prepared);
  backend.acceptWebhookStart = (prepared, receipt, services) => prepared.backend === 'temporal'
    ? undefined : backend.acceptScheduledStart(prepared, receipt, services);
  backend.prepareEventStart = async (params, services) => {
    const membership = await cohort(params.identity, params.flowId);
    if (nativeAlpha && (!temporalAvailable || membership)) {
      if (!native) throw unavailable();
      return native.prepareStart(params, { ...services, nativePlan: membership || undefined, admitPublishedVersion: !temporalAvailable });
    }
    if (!temporalAvailable) throw unavailable();
    return { ...params, backend: 'temporal', body: { input: params.input } };
  };
  backend.sendEventStart = (prepared, temporalStart) => prepared.backend === 'temporal'
    ? temporalStart({ identity: prepared.identity, flowId: prepared.flowId, version: prepared.version,
      input: prepared.body.input, triggerType: 'platform_event', workflowIdOverride: prepared.workflowIdOverride })
    : native.sendStart(prepared);
  backend.acceptEventStart = (prepared, receipt, services) => prepared.backend === 'temporal'
    ? undefined : backend.acceptScheduledStart(prepared, receipt, services);
  backend.prepareScheduledStart = async (params, services) => {
    if (!nativeAlpha || !native) throw unavailable();
    const membership = await cohort(params.identity, params.flowId);
    if (temporalAvailable && !membership) throw failure(422, 'NATIVE_SCHEDULE_UNAVAILABLE', 'Flow is not native');
    return native.prepareStart(params, { ...services, nativePlan: membership || undefined, admitPublishedVersion: !temporalAvailable });
  };
  backend.sendScheduledStart = prepared => native.sendStart(prepared);
  backend.acceptScheduledStart = async (prepared, receipt, services) => {
    await native.recordStart(prepared, receipt);
    await services.acceptNativeStart(prepared, receipt.runId);
    await locator.record(prepared.identity, prepared.workflowId, { backend: 'native', flowId: prepared.flowId,
      result: { executionId: prepared.workflowId, workflowId: prepared.workflowId, runId: receipt.runId, version: prepared.version, status: 'Running' } }, true);
  };
  backend.confirmedStartTime = (...args) => native.confirmedStartTime(...args);
  backend.scheduledStatus = (...args) => native.scheduledStatus(...args);
  backend.scheduledCancel = (...args) => native.scheduledCancel(...args);
  backend.nativeMonitoring = async params => {
    const recorded = await locator.get(params.identity, params.executionId);
    if (recorded?.backend !== 'native' && !await native?.isRecorded?.(params.executionId)) return null;
    if (!native) throw unavailable();
    await native.authorize(params);
    return { events: options => native.events(params, options), status: signal => native.status(params, signal), nodes: signal => native.nodes(params, signal) };
  };
  return backend;
}

export function workflowBackendFromEnv(env = process.env, { pool } = {}) {
  const locator = createBackendLocator(pool);
  if (env.FLOWS_NATIVE_ALPHA !== 'true' && !env.FLOWS_NATIVE_URL) {
    const backend = createWorkflowBackend({ locator, temporalAvailable: Boolean(env.TEMPORAL_ADDRESS) });
    backend.ensureSchema = locator.ensureSchema;
    return backend;
  }
  const plans = JSON.parse(env.FLOWS_NATIVE_PLANS ?? '[]');
  const runStore = pool ? createNativeRunStore(pool) : new Map();
  if (pool) configureFlowRunMetrics(pool);
  const native = createNativeWorkflowBackend({
    runStore, baseUrl: env.FLOWS_NATIVE_URL,
    issuer: env.FLOWS_NATIVE_ISSUER, audience: env.FLOWS_NATIVE_AUDIENCE,
    caller: env.FLOWS_NATIVE_CALLER, keyId: env.FLOWS_NATIVE_KEY_ID,
    privateKey: readFileSync(env.FLOWS_NATIVE_PRIVATE_KEY_FILE), plans,
  });
  const cohort = createNativeCohort({ pool, definitions: createFlowStore({ pool }), acceptDefinition: native.acceptDefinition });
  const backend = createWorkflowBackend({ locator, nativeAlpha: env.FLOWS_NATIVE_ALPHA === 'true', temporalAvailable: Boolean(env.TEMPORAL_ADDRESS), native, cohort: (identity, flowId) => cohort.resolve(identity, flowId) });
  backend.cohort = cohort;
  backend.reconcile = native.reconcile;
  backend.ensureSchema = async () => { await locator.ensureSchema(); await runStore.ensureSchema?.(); await cohort.ensureSchema(); };
  return backend;
}


// Native run ownership and replay metadata; credentials remain in their separate store.
export function createNativeRunStore(pool) {
  return {
    async ensureSchema() {
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_native_runs (
        execution_id text PRIMARY KEY, tenant_id text NOT NULL, workspace_id text NOT NULL,
        flow_id text NOT NULL, version integer NOT NULL, run_id text NOT NULL
      )`);
      await pool.query(readFileSync(new URL('../migrations/004-flow-native-runs-finished.sql', import.meta.url), 'utf8'));
      await pool.query(readFileSync(new URL('../migrations/005-flow-native-reconciliation.sql', import.meta.url), 'utf8'));
      await pool.query(readFileSync(new URL('../migrations/006-flow-native-run-input.sql', import.meta.url), 'utf8'));
      await pool.query(readFileSync(new URL('../migrations/007-flow-native-run-flow-ref.sql', import.meta.url), 'utf8'));
      await ensureFlowEventChainSchema(pool);
      await pool.query(readFileSync(new URL('../migrations/008-flow-native-run-parent.sql', import.meta.url), 'utf8'));
      await pool.query('ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS trigger_type text');
      await pool.query('ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS started_actor text');
      await pool.query('ALTER TABLE flow_native_runs ADD COLUMN IF NOT EXISTS continued_from text');
      await pool.query('CREATE INDEX IF NOT EXISTS flow_native_runs_continued_from ON flow_native_runs (tenant_id, workspace_id, flow_id, continued_from)');
      await pool.query(readFileSync(new URL('../migrations/009-flow-run-metrics.sql', import.meta.url), 'utf8'));
      await pool.query('REVOKE ALL ON TABLE flow_native_runs FROM PUBLIC');
      await pool.query(`DO $$ DECLARE data_role text; BEGIN
        FOREACH data_role IN ARRAY ARRAY['falcone_service', 'falcone_anon'] LOOP
          IF EXISTS (SELECT FROM pg_roles WHERE rolname = data_role) THEN
            EXECUTE format('REVOKE ALL ON TABLE flow_native_runs FROM %I', data_role);
            IF has_table_privilege(data_role, 'flow_native_runs', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
              RAISE EXCEPTION 'NATIVE_RUN_STORE_UNSAFE';
            END IF;
          END IF;
        END LOOP;
      END $$`);
    },
    async list(identity, flowId) {
      const { rows } = await pool.query('SELECT execution_id AS "executionId", tenant_id AS "tenantId", workspace_id AS "workspaceId", flow_id AS "flowId", version, run_id AS "runId", flow_ref AS "flowRef", trigger_type AS "triggerType", started_actor AS "startedActor", continued_from AS "continuedFrom" FROM flow_native_runs WHERE tenant_id=$1 AND workspace_id=$2 AND ($3::text IS NULL OR flow_id=$3)', [identity.tenantId, identity.workspaceId, flowId ?? null]);
      return rows;
    },
    async related(identity, flowId, runId, executionId) {
      const { rows } = await pool.query(`SELECT execution_id AS "executionId", tenant_id AS "tenantId", workspace_id AS "workspaceId", flow_id AS "flowId", run_id AS "runId", continued_from AS "continuedFrom"
        FROM flow_native_runs WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND (run_id=$4 OR continued_from=$5) ORDER BY (run_id=$4) DESC NULLS LAST, execution_id LIMIT 200`,
      [identity.tenantId, identity.workspaceId, flowId, runId ?? null, executionId]);
      return rows;
    },
    async functionCalls(identity, runId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [identity.tenantId, identity.workspaceId]);
        const { rows } = await client.query(`SELECT resource_id AS "resourceId", activation_id AS "activationId", payload->'flow'->>'operationId' AS "operationId"
          FROM fn_activations WHERE tenant_id=$1 AND workspace_id=$2 AND payload->'flow'->>'runId'=$3 AND resource_id IS NOT NULL ORDER BY started_at DESC, activation_id DESC`, [identity.tenantId, identity.workspaceId, runId]);
        await client.query('COMMIT');
        return rows;
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
    async finish(executionId, row) {
      const result = await pool.query(`UPDATE flow_native_runs SET finished_at = COALESCE(finished_at, now())
        WHERE execution_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND run_id=$4 AND finished_at IS NULL`,
      [executionId, row.tenantId, row.workspaceId, row.runId]);
      return result.rowCount === 1;
    },
    async unfinished() {
      const { rows } = await pool.query('SELECT * FROM flow_native_runs WHERE finished_at IS NULL ORDER BY reconciled_at NULLS FIRST, execution_id LIMIT 100');
      if (rows.length) await pool.query('UPDATE flow_native_runs SET reconciled_at=now() WHERE execution_id=ANY($1::text[])', [rows.map(row => row.execution_id)]);
      return rows.map(row => ({ executionId: row.execution_id, tenantId: row.tenant_id, workspaceId: row.workspace_id, runId: row.run_id, parentExecutionId: row.parent_execution_id }));
    },
    async get(executionId) {
      const { rows } = await pool.query('SELECT * FROM flow_native_runs WHERE execution_id = $1', [executionId]);
      const row = rows[0];
      return row && { ...(row.continued_from ? { continuedFrom: row.continued_from } : {}), ...(row.started_actor ? { startedActor: row.started_actor } : {}), ...(row.trigger_type ? { triggerType: row.trigger_type } : {}), tenantId: row.tenant_id, workspaceId: row.workspace_id, flowId: row.flow_id, version: row.version, runId: row.run_id, ...(row.flow_ref ? { flowRef: row.flow_ref } : {}), ...(row.parent_execution_id ? { parentExecutionId: row.parent_execution_id } : {}), ...(row.input == null ? {} : { input: row.input }), ...(row.finished_at ? { finishedAt: row.finished_at } : {}) };
    },
    async copyEventChain(row, runId) {
      await pool.query(`INSERT INTO flow_event_run_chains (tenant_id, workspace_id, run_id, chain_length)
        SELECT tenant_id, workspace_id, $4, chain_length FROM flow_event_run_chains
        WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 ON CONFLICT DO NOTHING`,
      [row.tenantId, row.workspaceId, row.runId, runId]);
    },
    async set(executionId, row, { replay = false } = {}) {
      const result = await pool.query('INSERT INTO flow_native_runs (execution_id, tenant_id, workspace_id, flow_id, version, run_id, input, flow_ref, parent_execution_id, trigger_type, started_actor, continued_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)' + (replay ? ' ON CONFLICT (execution_id) DO NOTHING' : ''), [executionId, row.tenantId, row.workspaceId, row.flowId, row.version, row.runId, row.input === undefined ? null : JSON.stringify(row.input), row.flowRef ?? null, row.parentExecutionId ?? null, row.triggerType ?? null, row.startedActor ?? null, row.continuedFrom ?? null]);
      return result.rowCount === 1;
    },
  };
}

// Immutable routing and start receipt are committed together before acknowledging a start.
export function createBackendLocator(pool) {
  const rows = new Map();
  const key = (identity, executionId) => JSON.stringify([identity.tenantId, identity.workspaceId, executionId]);
  return {
    async ensureSchema() {
      if (pool) {
        await pool.query(readFileSync(new URL('../migrations/001-flow-backend-locator.sql', import.meta.url), 'utf8'));
        await pool.query(readFileSync(new URL('../migrations/003-flow-backend-locator-cohort-version.sql', import.meta.url), 'utf8'));
      }
    },
    async get(identity, executionId) {
      if (!pool) return rows.get(key(identity, executionId));
      return (await pool.query('SELECT backend, flow_id AS "flowId" FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3', [identity.tenantId, identity.workspaceId, executionId])).rows[0];
    },
    async list(identity, flowId) {
      if (!pool) return [...rows.values()].filter(row => row.tenantId === identity.tenantId && row.workspaceId === identity.workspaceId && row.flowId === flowId && row.backend === 'native');
      return (await pool.query(`SELECT execution_id AS "executionId" FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND backend='native'`, [identity.tenantId, identity.workspaceId, flowId])).rows;
    },
    async record(identity, executionId, row, replay = false) {
      if (!pool) {
        const binding = key(identity, executionId);
        if (rows.has(binding)) { if (replay) return; throw new Error('Workflow locator already exists'); }
        rows.set(binding, { ...row, tenantId: identity.tenantId, workspaceId: identity.workspaceId, executionId });
        return;
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const scope = [identity.tenantId, identity.workspaceId, executionId];
        await client.query('INSERT INTO flow_start_receipts (tenant_id, workspace_id, execution_id, result) VALUES ($1,$2,$3,$4)' + (replay ? ' ON CONFLICT DO NOTHING' : ''), [...scope, row.result]);
        await client.query('INSERT INTO flow_backend_locators (tenant_id, workspace_id, execution_id, flow_id, backend, cohort_version) VALUES ($1,$2,$3,$4,$5,$6)' + (replay ? ' ON CONFLICT DO NOTHING' : ''), [...scope, row.flowId, row.backend, row.cohortVersion ?? null]);
        // Scheduled starts have their own replay key; an ad hoc trigger's HTTP response is 202.
        if (!replay) await httpIdempotencyContext.getStore()?.complete({ statusCode: 201, body: row.result }, client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    },
  };
}
