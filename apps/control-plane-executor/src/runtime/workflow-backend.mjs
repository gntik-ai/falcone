import { translateNativeDefinition } from './native-flow-definition.mjs';
import { httpIdempotencyContext } from '../../../../packages/internal-contracts/src/http-idempotency.mjs';
import { sign, randomUUID, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { createNativeCohort } from './flow-native-cohort.mjs';
import { createFlowStore } from './flow-executor.mjs';

// Additive beta copy (run input, invalid_input) of the pinned alpha2 schema; see docs/contracts/workflow/upstream-additive/PROVENANCE.json.
const schema = JSON.parse(readFileSync(new URL('../../../../docs/contracts/workflow/upstream-additive/packages/engine-api/contracts/engine-run-v1-alpha2/schema.json', import.meta.url)));
const MAX_INPUT_BYTES = 256 * 1024;
const ajv = new Ajv({ strict: false });
ajv.addFormat('date-time', value => !Number.isNaN(Date.parse(value)));
ajv.addSchema(schema);
const validate = (name, value) => {
  if (!ajv.getSchema(`${schema.$id}#/definitions/${name}`)(value)) {
    throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', `Invalid workflow backend ${name}`);
  }
};
const failure = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const unavailable = () => failure(503, 'WORKFLOW_BACKEND_UNAVAILABLE', 'Recorded workflow backend is temporarily unavailable.');
const lifecycle = new Set(['start_execution', 'get_execution', 'list_executions', 'cancel_execution', 'terminate_execution', 'retry_execution', 'send_signal']);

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
  const execute = (params, temporalDispatch) => temporalDispatch(params);
  return { execute, start: execute, get: execute };
}

/** Native alpha start/status adapter for accepted immutable published definitions. */
export function createNativeWorkflowBackend({ baseUrl, issuer, audience, caller, keyId, privateKey, plans = [], fetchImpl = fetch, now = Date.now, runStore = new Map() } = {}) {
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
  async function request(method, path, identity, body, definition = false) {
    const { tenantId, workspaceId, actorId } = identity;
    if (!tenantId || !workspaceId || !actorId) throw failure(401, 'UNAUTHENTICATED', 'Missing verified workflow identity');
    const iat = Math.floor(now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: keyId })}.${encode({ iss: issuer, aud: audience, sub: caller, tenantId, workspaceId, actorSubject: actorId, iat, nbf: iat, exp: iat + 60 })}`;
    const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString('base64url')}`;
    let response, data;
    try {
      response = await fetchImpl(new URL(path, endpoint), { method, redirect: 'error', signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      data = await response.json();
    } catch { throw unavailable(); }
    if (definition) {
      if (response.status === 422) throw failure(422, 'NATIVE_DEFINITION_REJECTED', `Unsupported node: ${data.node ?? data.unsupportedNode ?? data.nodeId ?? 'unknown'}${typeof data.reason === 'string' ? ` (${data.reason})` : ''}`);
      if (![200, 201].includes(response.status)) throw unavailable();
      return data;
    }
    if (response.status === 503) {
      validate(method === 'POST' ? 'RetryableUnavailable' : 'GetUnavailable', data);
      throw unavailable();
    }
    if (response.status === 404) {
      validate('RunNotFound', data);
      throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
    }
    if (response.status === 409) {
      validate('IdempotencyConflict', data);
      throw failure(409, 'WORKFLOW_START_CONFLICT', 'Workflow start conflict');
    }
    if (response.status === 422) {
      if (data?.reason === 'invalid_input') {
        validate('StartRejection', data);
        throw failure(422, 'INVALID_INPUT', `Invalid run input${data.field ? `: ${data.field}` : ''}`);
      }
      validate(data?.reason === 'attributes_limit_exceeded' ? 'AttributesLimitExceeded' : 'StartRejection', data);
      throw failure(422, 'WORKFLOW_START_REJECTED', 'Workflow start rejected');
    }
    if (!(method === 'POST' ? [200, 201] : [200]).includes(response.status)) throw unavailable();
    validate(method === 'POST' ? 'RunReceipt' : 'RunView', data);
    return data;
  }
  const backend = {
    async reconcile() {
      for (const row of await runs.unfinished?.() ?? []) {
        try {
          const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, {
            tenantId: row.tenantId, workspaceId: row.workspaceId, actorId: caller,
          });
          if (view.runId === row.runId && view.executionStatus === 'terminal') await runs.finish(row.executionId, row);
        } catch { /* A refused or unavailable run must not block other scopes. */ }
      }
    },
    owns,
    async acceptDefinition(identity, body) { return request('POST', '/definitions', identity, translateNativeDefinition(body), true); },
    async execute(params, _temporalDispatch, services) {
      const { identity, flowId, operation } = params;
      if (operation === 'start_execution') {
        let input = params.input;
        if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES)) throw failure(422, 'INVALID_INPUT', 'Invalid run input: input');
        const prepared = await services.prepareNativeStart({ ...params, input });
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
        const body = { idempotencyKey: randomUUID(), flowRef: plan.flowRef ?? flowId, definitionVersion: String(prepared.version), compiledPlanHash: plan.compiledPlanHash, ...(input === undefined ? {} : { input }) };
        validate('StartRunRequest', body);
        const receipt = await request('POST', '/runs', identity, body);
        const row = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version: prepared.version, runId: receipt.runId };
        await runs.set(prepared.workflowId, row);
        await services.acceptNativeStart(prepared, receipt.runId);
        return { executionId: prepared.workflowId, workflowId: prepared.workflowId, runId: receipt.runId, version: prepared.version, status: 'Running' };
      }
      if (operation === 'list_executions') throw failure(400, 'UNSUPPORTED_OPERATION', 'Native workflow operation is not supported');
      const row = await owns(params);
      if (!row) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
      if (operation !== 'get_execution') throw failure(400, 'UNSUPPORTED_OPERATION', 'Native workflow operation is not supported');
      const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, identity);
      if (view.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      if (view.executionStatus === 'terminal' && !row.finishedAt) {
        try { await runs.finish?.(params.executionId, row); } catch { /* Routing cleanup must not fail a status read. */ }
      }
      const status = { succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled', terminated: 'Terminated' }[view.terminalOutcome] ?? 'Running';
      const error = view.error && typeof view.error === 'object' && typeof view.error.code === 'string'
        ? { code: view.error.code, nodeId: typeof view.error.nodeId === 'string' ? view.error.nodeId : null } : null;
      const calls = await runs.functionCalls?.({ ...row, executionId: params.executionId }) ?? [];
      const nodes = [...new Set(calls.map(call => call.nodeId))].map(nodeId => ({ nodeId, functionCalls: calls.filter(call => call.nodeId === nodeId).map(({ resourceId, activationId }) => ({ resourceId, activationId })) }));
      const time = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
      return { executionId: params.executionId, workflowId: params.executionId, status, version: String(row.version), startedAt: time(view.startedAt), closedAt: time(view.closedAt),
        input: view.input ?? null, result: view.terminalOutcome === 'succeeded' ? view.output ?? null : null, ...(error ? { error } : {}), ...(nodes.length ? { nodes } : {}), events: [] };
    }
  };
  backend.start = backend.execute;
  backend.get = backend.execute;
  return backend;
}

export function createWorkflowBackend({ nativeAlpha = false, temporalAvailable = true, native, cohort = () => false, locator = createBackendLocator() } = {}) {
  const temporal = createTemporalWorkflowBackend();
  const backend = {
    async execute(params, dispatch, services) {
      if (!lifecycle.has(params.operation)) return temporal.execute(params, dispatch);
      const starting = params.operation === 'start_execution';
      const recorded = params.executionId ? await locator.get(params.identity, params.executionId) : null;
      const membership = starting && nativeAlpha ? await cohort(params.identity, params.flowId) : false;
      const automaticAdmission = nativeAlpha && !temporalAvailable;
      const selected = starting ? Boolean(membership) || automaticAdmission
        : params.operation === 'list_executions' ? (params.backend === 'native' || (!params.backend && !temporalAvailable)) : recorded?.backend === 'native';
      if (selected && !native) throw unavailable();
      if (params.operation === 'list_executions' && selected) {
        const rows = await locator.list(params.identity, params.flowId);
        return Promise.all(rows.map(row => native.get({ ...params, operation: 'get_execution', executionId: row.executionId }, dispatch, services)));
      }
      const method = starting ? 'start' : params.operation === 'get_execution' ? 'get' : 'execute';
      const startServices = starting ? { ...services, ...(typeof membership === 'object' && membership ? { nativePlan: membership } : {}), admitPublishedVersion: automaticAdmission } : services;
      let result;
      try {
        result = await (selected ? native : temporal)[method](params, dispatch, startServices);
      } catch (error) {
        if (error.statusCode === 503 || error.code === 'TEMPORAL_UNAVAILABLE') throw unavailable();
        throw error;
      }
      if (starting) await locator.record(params.identity, result.executionId, {
        backend: selected ? 'native' : 'temporal', flowId: params.flowId, result, cohortVersion: startServices?.nativeAdmission ? null : membership?.cohortVersion ?? null,
      });
      return result;
    }
  };
  backend.start = backend.execute;
  backend.get = backend.execute;
  return backend;
}

export function workflowBackendFromEnv(env = process.env, { pool } = {}) {
  const locator = createBackendLocator(pool);
  if (env.FLOWS_NATIVE_ALPHA !== 'true' && !env.FLOWS_NATIVE_URL) {
    const backend = createWorkflowBackend({ locator });
    backend.ensureSchema = locator.ensureSchema;
    return backend;
  }
  const plans = JSON.parse(env.FLOWS_NATIVE_PLANS ?? '[]');
  const runStore = pool ? createNativeRunStore(pool) : new Map();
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


// Separate from the definition and credential stores; contains routing metadata only.
export function createNativeRunStore(pool) {
  return {
    async ensureSchema() {
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_native_runs (
        execution_id text PRIMARY KEY, tenant_id text NOT NULL, workspace_id text NOT NULL,
        flow_id text NOT NULL, version integer NOT NULL, run_id text NOT NULL
      )`);
      await pool.query(readFileSync(new URL('../migrations/004-flow-native-runs-finished.sql', import.meta.url), 'utf8'));
      await pool.query(readFileSync(new URL('../migrations/005-flow-native-reconciliation.sql', import.meta.url), 'utf8'));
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
    async finish(executionId, row) {
      await pool.query(`UPDATE flow_native_runs SET finished_at = COALESCE(finished_at, now())
        WHERE execution_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND run_id=$4 AND finished_at IS NULL`,
      [executionId, row.tenantId, row.workspaceId, row.runId]);
    },
    async unfinished() {
      const { rows } = await pool.query('SELECT * FROM flow_native_runs WHERE finished_at IS NULL ORDER BY reconciled_at NULLS FIRST, execution_id LIMIT 100');
      if (rows.length) await pool.query('UPDATE flow_native_runs SET reconciled_at=now() WHERE execution_id=ANY($1::text[])', [rows.map(row => row.execution_id)]);
      return rows.map(row => ({ executionId: row.execution_id, tenantId: row.tenant_id, workspaceId: row.workspace_id, runId: row.run_id }));
    },
    async get(executionId) {
      const { rows } = await pool.query('SELECT * FROM flow_native_runs WHERE execution_id = $1', [executionId]);
      const row = rows[0];
      return row && { tenantId: row.tenant_id, workspaceId: row.workspace_id, flowId: row.flow_id, version: row.version, runId: row.run_id, ...(row.finished_at ? { finishedAt: row.finished_at } : {}) };
    },
    async functionCalls({ tenantId, workspaceId, flowId, runId }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.workspace_id', $2, true)", [tenantId, workspaceId]);
        // Functions may not have been enabled on an older installation yet.
        const installed = (await client.query("SELECT to_regclass('fn_activations') AS table_name")).rows[0]?.table_name;
        const { rows } = installed ? await client.query(`SELECT payload->'flow'->>'operationId' AS "nodeId",
          resource_id AS "resourceId", activation_id AS "activationId"
          FROM fn_activations WHERE tenant_id=$1 AND workspace_id=$2
          AND payload->'flow'->>'flowId'=$3 AND payload->'flow'->>'runId'=$4
          AND resource_id IS NOT NULL AND payload->'flow'->>'operationId' IS NOT NULL
          ORDER BY started_at DESC, activation_id DESC`, [tenantId, workspaceId, flowId, runId]) : { rows: [] };
        await client.query('COMMIT');
        return rows;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    },
    async set(executionId, row) {
      await pool.query('INSERT INTO flow_native_runs (execution_id, tenant_id, workspace_id, flow_id, version, run_id) VALUES ($1,$2,$3,$4,$5,$6)', [executionId, row.tenantId, row.workspaceId, row.flowId, row.version, row.runId]);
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
    async record(identity, executionId, row) {
      if (!pool) {
        const binding = key(identity, executionId);
        if (rows.has(binding)) throw new Error('Workflow locator already exists');
        rows.set(binding, { ...row, tenantId: identity.tenantId, workspaceId: identity.workspaceId, executionId });
        return;
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const scope = [identity.tenantId, identity.workspaceId, executionId];
        await client.query('INSERT INTO flow_start_receipts (tenant_id, workspace_id, execution_id, result) VALUES ($1,$2,$3,$4)', [...scope, row.result]);
        await client.query('INSERT INTO flow_backend_locators (tenant_id, workspace_id, execution_id, flow_id, backend, cohort_version) VALUES ($1,$2,$3,$4,$5,$6)', [...scope, row.flowId, row.backend, row.cohortVersion ?? null]);
        await httpIdempotencyContext.getStore()?.complete({ statusCode: 201, body: row.result }, client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    },
  };
}
