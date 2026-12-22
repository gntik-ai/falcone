import { readKnativeAvailability } from '../../scripts/lib/python-knative-availability.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { resolve, relative, isAbsolute } from 'node:path';
import { migrationEndpoint } from '../../scripts/lib/python-workspace-migration-adapters.mjs';
import { createRevisionRouteStore } from '../../apps/control-plane/revision-route-store.mjs';
import { createActiveRevisionBinding } from '../../apps/control-plane/functions-api/revisions/active-binding.mjs';
import { runPythonAlphaJourney } from './python-alpha-journey.mjs';
import { workloadNames } from './python-alpha-evidence.mjs';
import { assemblePythonAlphaSource } from '../../scripts/lib/python-alpha-source.mjs';

const exec = promisify(execFile);
const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const safeCodes = codes => (codes ?? []).filter(code => /^[A-Z][A-Z0-9_-]*$/.test(code)).join(',');
const requireValue = (value, name) => assert.ok(value, `MISSING_PREREQUISITE:${name}`);

export async function readSeededAlphaComponent(db, scope, sourceDigest, artifactDigest) {
  const active = await createActiveRevisionBinding(db).read(scope);
  const stored = await createRevisionRouteStore(db).getRevision(scope, active.revision_id);
  assert.equal(stored?.record.code_digest, sourceDigest, 'ACTIVE_REVISION_SOURCE_MISMATCH');
  if (artifactDigest !== undefined) assert.equal(stored?.record.artifact_digest, artifactDigest, 'ACTIVE_REVISION_ARTIFACT_MISMATCH');
  assert.equal(stored?.record.profile, 'python', 'ACTIVE_REVISION_PROFILE_MISMATCH');
  assert.equal(stored?.record.runtime_mode, 'wasm', 'ACTIVE_REVISION_RUNTIME_MISMATCH');
  return { artifactDigest: stored.record.artifact_digest, revisionId: active.revision_id, revisionGeneration: active.generation };
}

export async function runStaging(config, env = process.env, options = {}) {
  assert.equal(env.FUNCTIONS_NATIVE_ALPHA, 'true', 'ALPHA_NOT_ENABLED');
  for (const name of ['DATABASE_URL', 'FUNCTIONS_MIGRATION_OPERATOR_TOKEN', 'FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN', 'FUNCTIONS_MIGRATION_API_URL', 'NATIVE_WORKER_READINESS_URL']) requireValue(env[name], name);
  for (const name of ['tenantId', 'workspaceId', 'namedWorkspaceId', ...(options.inMemory ? [] : ['evidencePath'])]) requireValue(config[name], name);
  if (!options.inMemory) {
    const evidenceRelative = relative(resolve('docs'), resolve(config.evidencePath));
    assert.ok(evidenceRelative && !evidenceRelative.startsWith('..') && !isAbsolute(evidenceRelative), 'EVIDENCE_PATH_MUST_BE_UNDER_DOCS');
  }
  assert.notEqual(config.workspaceId, config.namedWorkspaceId, 'NAMED_WORKSPACE_MUST_BE_SEPARATE');
  assert.equal(config.functions?.length, workloadNames.length, 'REUSED_WORKLOAD_FUNCTIONS_REQUIRED');
  assert.equal(new Set(config.functions.map(fn => fn.functionId)).size, workloadNames.length);
  assert.deepEqual(config.functions.map(fn => fn.workload).sort(), [...workloadNames].sort());
  requireValue(config.namedFunctionIds?.length, 'namedFunctionIds');
  for (const fn of config.functions) {
    requireValue(fn.functionId, 'functionId');
    if (config.reuseSeededComponent) continue;
    requireValue(fn.componentPath, `component:${fn.workload}`);
    requireValue(fn.payloadPath, `prebuilt-payload:${fn.workload}`);
  }
  for (const fn of config.functions) {
    if (config.reuseSeededComponent) continue;
    try { await readFile(fn.componentPath); await json(fn.payloadPath); }
    catch { throw new Error(`MISSING_PREREQUISITE:COMPONENT_OR_PAYLOAD:${fn.workload}`); }
  }
  const workloads = await readOwnerWorkloads();
  const api = migrationEndpoint(env.FUNCTIONS_MIGRATION_API_URL);
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  const request = async (path, method = 'GET', body) => {
    let response;
    try {
      const token = options.operatorToken ? await options.operatorToken('functions') : env.FUNCTIONS_MIGRATION_OPERATOR_TOKEN;
      response = await fetch(new URL(path, api), { method, redirect: 'error', signal: AbortSignal.timeout(180000),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error('STAGING_API_UNAVAILABLE'); }
    if (!response.ok) {
      let code;
      try { code = (await response.json()).code; } catch { /* Never retain response text. */ }
      throw stagingApiFailure(response.status, code, path);
    }
    return response.json();
  };
  const scoped = async operation => {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [config.tenantId, config.workspaceId]);
      return await operation(db);
    } finally { await db.query('ROLLBACK'); db.release(); }
  };
  const path = id => `/v1/functions/actions/${encodeURIComponent(id)}`;
  const selection = id => request(`/v1/platform/functions/${encodeURIComponent(id)}/backend-selection`);
  // json-transform is the sole workload; workspace verification uses its input.
  const command = async (workspace, flags = []) => {
    let result;
    try {
      const token = options.operatorToken ? await options.operatorToken(workspace === config.namedWorkspaceId ? 'dry-run' : 'functions')
        : workspace === config.namedWorkspaceId ? env.FUNCTIONS_MIGRATION_NAMED_OPERATOR_TOKEN : env.FUNCTIONS_MIGRATION_OPERATOR_TOKEN;
      result = await exec(process.execPath, ['scripts/migrate-python-workspace.mjs', '--tenant', config.tenantId,
        '--workspace', workspace, '--idle-workspace', '--verification-input', JSON.stringify(workloads[0].input), ...flags], {
        env: { ...env, FUNCTIONS_MIGRATION_OPERATOR_TOKEN: token }, timeout: 900000, maxBuffer: 8 * 1024 * 1024 });
    } catch (error) {
      // Refusals exit one and still carry a structured report. Never print child output.
      if (error.code !== 1 || !error.stdout) throw new Error('MIGRATION_COMMAND_FAILED');
      result = error;
    }
    let report;
    try { report = JSON.parse(result.stdout); } catch { throw new Error('MIGRATION_REPORT_INVALID'); }
    assert.deepEqual(report.diagnostics, [], `MIGRATION_INSTALLATION_PREREQUISITE_FAILED:${safeCodes(report.diagnostics)}`);
    return report;
  };
  const verifyMove = report => {
    assert.deepEqual(report.functions.map(fn => fn.functionId).sort(), config.functions.map(fn => fn.functionId).sort());
    assert.ok(report.functions.every(fn => ['verified', 'unchanged'].includes(fn.result)),
      `MIGRATION_REFUSED:${safeCodes(report.functions.flatMap(fn => fn.diagnostics))}`);
  };
  const commit = options.inMemory ? config.commit : (await exec('git', ['rev-parse', 'HEAD'])).stdout;
  try {
    const knativeAvailable = await readKnativeAvailability(env, () => request('/v1/platform/runtime/knative'));
    env = { ...env, FUNCTIONS_KNATIVE_AVAILABLE: String(knativeAvailable) };
    return await runPythonAlphaJourney({ ...config, knativeAvailable, commit: commit.trim() }, {
      preflight: async () => {
        const rows = await scoped(async db => (await db.query('SELECT resource_id FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2', [config.tenantId, config.workspaceId])).rows);
        assert.deepEqual(rows.map(row => row.resource_id).sort(), config.functions.map(fn => fn.functionId).sort(), 'DEDICATED_TEST_WORKSPACE_REQUIRED');
        for (const fn of config.functions) {
          const detail = await request(path(fn.functionId));
          assert.equal(detail.workspaceId, config.workspaceId);
          assert.equal(detail.tenantId, config.tenantId);
          fn.actionName = detail.actionName;
          assert.match(detail.execution?.runtime ?? '', /^python(?:[:-]|$)/, 'FUNCTION_NOT_PYTHON');
          fn.runtime = detail.execution.runtime;
          assert.equal((await selection(fn.functionId)).backend, 'knative', 'PYTHON_STARTING_SELECTION_MISMATCH');
        }
        // This exercises the deployed installation gates without changing selection.
        const report = await command(config.workspaceId, ['--dry-run']);
        const installationCodes = report.functions.flatMap(fn => fn.diagnostics).filter(code =>
          ['WORKER_NOT_READY', 'COMPONENT_EVIDENCE_INVALID', 'COMPONENT_BUILD_EVIDENCE_MISMATCH'].includes(code));
        assert.deepEqual(installationCodes, [], `MISSING_PREREQUISITE:${safeCodes(installationCodes)}`);
      },
      workloads: () => readOwnerWorkloads(),
      moveBack: async () => {
        const report = await command(config.workspaceId, ['--move-back']);
        verifyMove(report);
        for (const fn of config.functions) assert.equal((await selection(fn.functionId)).backend, 'knative');
        return report.functions.map(fn => ({ functionId: fn.functionId, backend: fn.afterBackend,
          generation: fn.generation, activationId: fn.activationId, verification: fn.verification ?? (knativeAvailable ? 'invocation' : 'selection-only') }));
      },
      deploySource: async workload => {
        const fn = config.functions.find(item => item.workload === workload.name);
        const response = config.reuseSeededComponent ? { resourceId: fn.functionId } : await request(path(fn.functionId), 'PATCH', { actionName: fn.actionName, workspaceId: config.workspaceId,
          source: { inlineCode: workload.source }, execution: { runtime: fn.runtime, entrypoint: workload.entrypoint ?? 'handle' } });
        assert.equal(response.resourceId, fn.functionId);
        return { functionId: fn.functionId, sourceDigest: digest(workload.source),
          ownerCommit: workload.ownerCommit, ownerRepository: workload.ownerRepository, fixtureFiles: workload.fixtureFiles };
      },
      deployComponent: async fn => {
        if (config.reuseSeededComponent) {
          return scoped(db => readSeededAlphaComponent(db, {
            tenant_id: config.tenantId, workspace_id: config.workspaceId, function_id: fn.functionId,
          }, fn.sourceDigest, config.functions.find(item => item.functionId === fn.functionId).artifactDigest));
        }
        const files = config.functions.find(item => item.functionId === fn.functionId);
        const bytes = await readFile(files.componentPath);
        const payload = await json(files.payloadPath);
        assert.equal(payload.sourceDigest, fn.sourceDigest, 'COMPONENT_SOURCE_MISMATCH');
        assert.equal(payload.artifactDigest, digest(bytes), 'COMPONENT_DIGEST_MISMATCH');
        await request(path(fn.functionId), 'PATCH', { actionName: files.actionName,
          prebuiltComponent: { ...payload, componentBase64: bytes.toString('base64') } });
        const binding = await scoped(async db => {
          const scope = { tenant_id: config.tenantId, workspace_id: config.workspaceId, function_id: fn.functionId };
          const active = await createActiveRevisionBinding(db).read(scope);
          const stored = await createRevisionRouteStore(db).getRevision(scope, active.revision_id);
          assert.equal(stored?.record.code_digest, fn.sourceDigest, 'ACTIVE_REVISION_SOURCE_MISMATCH');
          assert.equal(stored?.record.artifact_digest, payload.artifactDigest, 'ACTIVE_REVISION_ARTIFACT_MISMATCH');
          return active;
        });
        return { artifactDigest: payload.artifactDigest, revisionId: binding.revision_id, revisionGeneration: binding.generation };
      },
      move: async () => {
        const report = await command(config.workspaceId);
        verifyMove(report);
        return report.functions.map(fn => ({ functionId: fn.functionId, backend: fn.afterBackend,
          generation: fn.generation, activationId: fn.activationId, verification: fn.verification,
          warmup: fn.warmup, result: fn.result }));
      },
      invoke: async (fn, input) => {
        // The current Functions API reports no public URL in detail or invocation responses.
        const derivedInvocationUrl = new URL(`${path(fn.functionId)}/invocations`, api).href;
        const detail = await request(path(fn.functionId));
        assert.equal(detail.resourceId, fn.functionId);
        const response = await request(`${path(fn.functionId)}/invocations`, 'POST', input);
        assert.equal(response.status, 'completed', 'PUBLIC_INVOCATION_FAILED');
        const activation = await scoped(async db => (await db.query(`SELECT activation_id,backend,status,result FROM fn_activations
          WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND activation_id=$4`,
        [config.tenantId, config.workspaceId, fn.functionId, response.invocationId])).rows[0]);
        requireValue(activation, 'ACTIVATION_HISTORY');
        const history = await request(`${path(fn.functionId)}/activations`);
        for (const activationId of [activation.activation_id, ...(fn.before ? [fn.before.activationId] : [])]) {
          assert.ok(history.items.some(item => item.activationId === activationId), 'PUBLIC_ACTIVATION_HISTORY_MISSING');
        }
        const selected = await selection(fn.functionId);
        return { functionId: detail.resourceId, derivedInvocationUrl, activationId: activation.activation_id, backend: activation.backend,
          status: activation.status, result: activation.result, generation: selected.generation };
      },
      namedDryRun: async () => {
        const report = await command(config.namedWorkspaceId, ['--dry-run']);
        return config.namedFunctionIds.map(functionId => {
          const row = report.functions.find(fn => fn.functionId === functionId);
          requireValue(row, 'NAMED_FUNCTION_NOT_FOUND');
          assert.ok(['planned', 'unchanged', 'refused'].includes(row.result));
          return { functionId, result: row.result === 'refused' ? 'refused' : 'pass', codes: row.diagnostics };
        });
      },
      smoke: async name => {
        const argv = config.smoke?.[name] ?? defaultSmokeCommand(name);
        const smokeEnv = { ...env, ...(options.operatorToken ? {
          ALPHA_PROOF_API_TOKEN: await options.operatorToken(name === 'function' ? 'functions-test' : 'flows-test'),
        } : {}) };
        delete smokeEnv.NODE_TEST_CONTEXT;
        requireValue(Array.isArray(argv) && argv.length > 0, `EXISTING_STAGING_${name.toUpperCase()}_SMOKE`);
        let output;
        try { output = await exec(argv[0], argv.slice(1), { env: smokeEnv, timeout: 900000, maxBuffer: 8 * 1024 * 1024 }); }
        catch { throw new Error(`STAGING_${name.toUpperCase()}_SMOKE_FAILED`); }
        verifySmokeOutput(output.stdout);
      },
    }, options);
  } finally { await pool.end(); }
}

export async function readOwnerWorkloads() {
  const root = new URL('../fixtures/python-alpha/', import.meta.url);
  const provenance = JSON.parse(await readFile(new URL('provenance.json', root), 'utf8'));
  const files = new Map();
  for (const pin of provenance.files) {
    assert.ok(!pin.localPath.split('/').includes('..') && !pin.localPath.startsWith('/'));
    const bytes = await readFile(new URL(pin.localPath, root));
    assert.equal(digest(bytes), `sha256:${pin.sha256}`, 'OWNER_FIXTURE_DIGEST_MISMATCH');
    files.set(pin.localPath, bytes.toString('utf8'));
  }
  const input = JSON.parse(files.get('json-transform/request.json'));
  const cases = JSON.parse(files.get('json-transform/cases.json'));
  assert.equal(cases.example, 'json-transform');
  assert.equal(cases.cases.length, 1);
  assert.deepEqual(input, cases.cases[0].params);
  return [{ name: 'json-transform', source: assemblePythonAlphaSource(files.get('json-transform/handler.py')),
    entrypoint: 'handle', input, expected: cases.cases[0].expected,
    ownerCommit: provenance.commit, ownerRepository: provenance.repository, fixtureFiles: provenance.files }];
}

export function verifySmokeOutput(output) {
  assert.match(output, /# tests [1-9][0-9]*/);
  assert.match(output, /# fail 0\b/);
  assert.match(output, /# skipped 0\b/);
  assert.match(output, /# todo 0\b/);
  assert.doesNotMatch(output, /^\s*(?:not )?ok\b[^\n]*# (?:SKIP|TODO)\b/im);
  assert.doesNotMatch(output, /^# (?:fail|skipped|todo) [1-9][0-9]*\b/m);
  assert.doesNotMatch(output, /^not ok\b/m);
}

export function stagingApiFailure(status, code, path) {
  if (status === 404 && code === 'NO_ROUTE' && path.endsWith('/backend-selection')) {
    return new Error('ALPHA_NOT_ENABLED:BACKEND_SELECTION_ROUTE_UNAVAILABLE');
  }
  return new Error(`STAGING_API_HTTP_${status}:${safeCodes([code])}`);
}

export function defaultSmokeCommand(name) {
  const file = name === 'function' ? 'functions' : name === 'workflow' ? 'workflows' : null;
  if (!file) throw new Error('UNKNOWN_STAGING_SMOKE');
  return [process.execPath, '--test', fileURLToPath(new URL(`../staging-smoke/${file}.test.mjs`, import.meta.url))];
}
