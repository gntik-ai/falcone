import { NATIVE_NODE_KINDS } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import assert from 'node:assert/strict';
import { readKnativeAvailability } from '../../scripts/lib/python-knative-availability.mjs';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { readOwnerWorkloads } from './python-alpha-staging.mjs';
import { withPostgresSsl } from '../../packages/internal-contracts/src/transport-security.mjs';
import { createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { publishNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort-cli.mjs';
import { createJwtVerifier, jwtVerifierOptionsFromEnv } from '../../apps/control-plane-executor/src/runtime/jwt-verify.mjs';
import { flowNativeEvidence, flowRehearsalEvidence, writeFlowEvidence, nativeRefusedCodes } from './flow-alpha-evidence.mjs';

export { nativeRefusedCodes } from './flow-alpha-evidence.mjs';

export async function runFlowStaging(config, env = process.env, options = {}) {
  assert.equal(env.FLOWS_NATIVE_ALPHA, 'true', 'ALPHA_NOT_ENABLED');
  for (const key of ['FLOW_ALPHA_OPERATOR_TOKEN', 'FLOW_ALPHA_API_TOKEN', 'DATABASE_URL', 'FLOW_ALPHA_API_URL']) assert.ok(env[key], `MISSING_PREREQUISITE:${key}`);
  const origin = new URL(env.FLOW_ALPHA_API_URL);
  assert.equal(origin.protocol, 'https:');
  assert.ok(!(origin.username || origin.password || origin.search || origin.hash), 'API_ORIGIN_MUST_NOT_CONTAIN_CREDENTIALS_OR_QUERY');
  for (const key of ['workspaceId', 'tenantId', 'nativeFlowId', 'refusedFlowId', 'functionId']) assert.ok(config[key], `MISSING_CONFIG:${key}`);
  assert.notEqual(config.nativeFlowId, config.refusedFlowId);
  if (!options.inMemory) {
    assert.ok(config.evidencePath, 'MISSING_CONFIG:evidencePath');
    const destination = relative(resolve('docs'), resolve(config.evidencePath));
    assert.ok(destination && !destination.startsWith('..') && !isAbsolute(destination), 'EVIDENCE_PATH_MUST_BE_UNDER_DOCS');
  }
  const dependencies = options.dependencies ?? {};
  const pool = dependencies.pool ?? new pg.Pool(withPostgresSsl({ connectionString: env.DATABASE_URL }));
  const scopedQuery = async (sql, values) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", [config.tenantId, config.workspaceId]);
      return await client.query(sql, values);
    } finally { await client.query('ROLLBACK'); client.release(); }
  };
  const rehearsal = options.rehearsal === true;
  const nativeOnly = options.nativeOnly === true;
  let knativeAvailable = true;
  const steps = {};
  const report = { commit: config.commit ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    time: new Date().toISOString(), tenantId: config.tenantId, workspaceId: config.workspaceId, steps };
  const verifier = dependencies.verifier ?? createJwtVerifier(jwtVerifierOptionsFromEnv(env));
  const command = (version, flags) => (dependencies.publishNativeCohort ?? publishNativeCohort)({ args: [config.workspaceId, String(version), 'Staging flow alpha proof', ...flags],
    token: env.FLOW_ALPHA_OPERATOR_TOKEN, verifier, pool, env });
  const request = async (path, method = 'GET', body, operator = false, timeoutMs = 30000) => {
    let response;
    try {
      response = await (dependencies.fetch ?? fetch)(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${operator ? env.FLOW_ALPHA_OPERATOR_TOKEN : env.FLOW_ALPHA_API_TOKEN}`, 'content-type': 'application/json' },
        ...(['POST', 'PUT'].includes(method) ? { body: JSON.stringify(body ?? {}) } : {}) });
    } catch { throw new Error('STAGING_API_UNAVAILABLE'); }
    assert.ok(response.ok, `STAGING_API_HTTP_${response.status}`);
    return response.json();
  };
  const run = async (flowId, backend) => {
    const path = `/v1/flows/workspaces/${encodeURIComponent(config.workspaceId)}/flows/${encodeURIComponent(flowId)}/executions`;
    const receipt = await request(path, 'POST');
    assert.ok(receipt.executionId);
    let status;
    const deadline = Date.now() + 180000;
    do {
      status = await request(`${path}/${encodeURIComponent(receipt.executionId)}`);
      if (['Completed', 'Failed', 'Cancelled', 'Terminated', 'TimedOut'].includes(status.status)) break;
      await delay(1000);
    } while (Date.now() < deadline);
    assert.equal(status.status, 'Completed', 'FLOW_NOT_SUCCESSFUL');
    const locator = (await pool.query('SELECT backend, cohort_version FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3',
      [config.tenantId, config.workspaceId, receipt.executionId])).rows[0];
    assert.equal(locator?.backend, backend, 'LOCATOR_BACKEND_MISMATCH');
    const native = (await pool.query('SELECT run_id FROM flow_native_runs WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3',
      [config.tenantId, config.workspaceId, receipt.executionId])).rows[0];
    if (backend === 'native') {
      if (nativeOnly) {
        assert.equal(locator.cohort_version, null, 'NATIVE_COHORT_MUST_BE_NULL');
        assert.ok(native?.run_id, 'NATIVE_ENGINE_RUN_REQUIRED');
      }
      else assert.equal(Number(locator.cohort_version), report.cohortVersion);
    }
    return { executionId: receipt.executionId, runId: native?.run_id ?? receipt.runId, backend, status: status.status, ...(nativeOnly ? { cohortVersion: locator.cohort_version } : {}) };
  };
  const nativeRefused = async () => {
    const fail = code => { throw Object.assign(new Error(code), { nativeRefusedCode: code }); };
    const auditRows = async () => (await scopedQuery(
      "SELECT id, actor_id, new_state FROM plan_audit_events WHERE tenant_id=$1 AND action_type='workspace.function.invoke' AND new_state->>'resourceId'=$2",
      [config.tenantId, config.functionId])).rows;
    const baseline = new Set((await auditRows()).map(row => row.id));
    const path = `/v1/flows/workspaces/${encodeURIComponent(config.workspaceId)}/flows/${encodeURIComponent(config.nativeFlowId)}/executions`;
    const now = dependencies.now ?? Date.now;
    const pause = dependencies.delay ?? delay;
    const deadline = now() + 180000;
    let receipt;
    try { receipt = await request(path, 'POST'); } catch { fail('START_REFUSED'); }
    if (!receipt?.executionId) fail('START_REFUSED');
    const locator = (await pool.query('SELECT backend, cohort_version FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3',
      [config.tenantId, config.workspaceId, receipt.executionId])).rows[0];
    if (locator?.backend !== 'native') fail('WRONG_BACKEND');
    if (Number(locator.cohort_version) !== report.cohortVersion) fail('WRONG_COHORT');
    const native = (await pool.query('SELECT run_id FROM flow_native_runs WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3',
      [config.tenantId, config.workspaceId, receipt.executionId])).rows[0];
    if (!native?.run_id) fail('ENGINE_RUN_MISSING');
    let status;
    do {
      if (now() >= deadline) fail('NEVER_ENDED');
      try { status = await request(`${path}/${encodeURIComponent(receipt.executionId)}`, 'GET', undefined, false, Math.min(30000, deadline - now())); } catch { fail('NEVER_ENDED'); }
      if (['Completed', 'Failed', 'Cancelled', 'Terminated', 'TimedOut'].includes(status?.status)) break;
      if (now() >= deadline) fail('NEVER_ENDED');
      await pause(1000);
    } while (now() < deadline);
    if (!['Completed', 'Failed', 'Cancelled', 'Terminated', 'TimedOut'].includes(status?.status)) fail('NEVER_ENDED');
    if (status.status !== 'Failed') fail('UNEXPECTED_END');
    // Audit writes are best effort and may finish just after the worker's response.
    let calls;
    do {
      calls = (await auditRows()).filter(row => !baseline.has(row.id));
      if (calls.length || now() >= deadline) break;
      await pause(1000);
    } while (now() < deadline);
    if (!calls.length) fail('CALL_NEVER_ARRIVED');
    if (calls.length !== 1) fail('MORE_THAN_ONE_CALL');
    const call = calls[0];
    if (!call.actor_id || call.actor_id === 'unknown'
      || call.new_state?.serviceAccountClientId !== `sa-alpha-proof-invoker-${config.workspaceId}`
      || [401, 403].includes(call.new_state?.status) || call.new_state?.code === 'ACTION_NOT_FOUND') fail('REFUSED_FOR_IDENTITY');
    if (call.new_state?.workspaceId !== config.workspaceId || call.new_state?.status !== 409
      || call.new_state?.code !== 'FUNCTION_NOT_BUILT') fail('REFUSED_FOR_ANOTHER_REASON');
    return { executionId: receipt.executionId, runId: native.run_id, backend: 'native', cohortVersion: report.cohortVersion,
      status: 'Failed', functionId: config.functionId, serviceAccountClientId: call.new_state.serviceAccountClientId,
      auditId: call.id, actorId: call.actor_id, code: 'FUNCTION_NOT_BUILT', auditStatus: 409 };
  };
  let currentStep;
  const step = name => { currentStep = name; options.onStep?.(name); };
  let cohortVersion, previousSelection, selected, primaryError;
  const selectionPath = `/v1/platform/functions/${encodeURIComponent(config.functionId)}/backend-selection`;
  const select = body => request(selectionPath, 'PUT', body, true);
  try {
    step('preflight');
    if (nativeOnly) assert.ok(!env.TEMPORAL_ADDRESS, 'TEMPORAL_MUST_BE_ABSENT');
    const active = (await pool.query('SELECT record FROM flow_native_cohort_versions ORDER BY version DESC LIMIT 1')).rows[0]?.record;
    assert.ok(!(active?.entries ?? []).some(row => row.tenantId === config.tenantId && row.workspaceId === config.workspaceId), 'TEST_WORKSPACE_MUST_START_OUTSIDE_COHORT');
    const store = dependencies.store ?? createFlowStore({ pool });
    const flows = await store.listDefinitions(config);
    assert.deepEqual(flows.map(flow => flow.flowId).sort(), [config.nativeFlowId, config.refusedFlowId].sort(), 'DEDICATED_TEST_WORKSPACE_REQUIRED');
    const definition = (await store.getLatestVersion({ ...config, flowId: config.nativeFlowId, includeDefinition: true }))?.definition;
    assert.ok(definition?.nodes?.some(node => node.type === 'sequence'), 'SEQUENCE_REQUIRED');
    assert.ok(definition.nodes.every(node => ['sequence', 'task'].includes(node.type)), 'ALPHA_SHAPE_REQUIRED');
    const tasks = definition.nodes.filter(node => node.type === 'task');
    assert.equal(tasks.length, 1, 'ONE_FUNCTION_TASK_REQUIRED');
    assert.equal(tasks[0].taskType, 'functions.invoke', 'FUNCTION_INVOKE_REQUIRED');
    assert.equal(tasks[0].input?.actionId, config.functionId, 'FUNCTION_BINDING_MISMATCH');
    if (rehearsal) {
      const control = (await store.getLatestVersion({ ...config, flowId: config.refusedFlowId, includeDefinition: true }))?.definition;
      assert.ok(control?.nodes?.length && control.nodes.every(node => ['parallel', 'wait'].includes(node.type)), 'REHEARSAL_CONTROL_MUST_ONLY_WAIT');
      const fixture = (await scopedQuery(`SELECT action_name, runtime, ksvc_name,
        EXISTS (SELECT 1 FROM function_revisions WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3) AS has_revision
        FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3`,
        [config.tenantId, config.workspaceId, config.functionId])).rows[0];
      assert.ok(fixture?.action_name === 'json-transform' && fixture.runtime === 'python:3.12'
        && !fixture.ksvc_name && fixture.has_revision === false, 'REHEARSAL_FUNCTION_MUST_HAVE_NO_RUNTIME');
    }
    if (nativeOnly) knativeAvailable = await readKnativeAvailability(env, () => request('/v1/platform/runtime/knative', 'GET', undefined, true));
    steps.preflight = 'passed';
    if (!nativeOnly) {
      step('publish');
      const publication = await command(active?.version ?? 0, ['--workspace']);
      cohortVersion = publication.version;
      report.cohortVersion = cohortVersion;
      assert.equal(publication.report.find(row => row.flowId === config.nativeFlowId)?.result, 'accepted');
      const refused = publication.report.find(row => row.flowId === config.refusedFlowId);
      assert.equal(refused?.result, 'refused');
      assert.ok(refused.reason);
      steps.publish = 'passed';
    }
    if (!rehearsal) {
      step('select-native');
      previousSelection = await request(selectionPath, 'GET', undefined, true);
      selected = await select({ backend: 'native', targetMode: 'wasm', generation: Number(previousSelection.generation) });
      report.functionSelection = { previous: previousSelection.backend, selected: selected.backend };
      assert.equal(selected.backend, 'native', 'FUNCTION_NATIVE_SELECTION_REQUIRED');
      steps['select-native'] = 'passed';
      step('warm-function');
      const now = dependencies.now ?? Date.now;
      const started = now();
      const deadline = started + 180000;
      const input = (await readOwnerWorkloads())[0].input;
      const warmup = report.warmup = { attempts: 0, durationMs: 0 };
      try {
        while (true) {
          assert.ok(now() < deadline, 'FUNCTION_WARMUP_EXHAUSTED');
          warmup.attempts++;
          let response, body, timedOut = false;
          try {
            response = await (dependencies.fetch ?? fetch)(new URL(`/v1/functions/actions/${encodeURIComponent(config.functionId)}/invocations`, origin), {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, deadline - now())),
              headers: { authorization: `Bearer ${env.FLOW_ALPHA_OPERATOR_TOKEN}`, 'content-type': 'application/json' },
              body: JSON.stringify(input),
            });
            if (response.ok) body = await response.json();
          } catch (error) {
            if (!['TimeoutError', 'AbortError'].includes(error.name)) throw new Error('FUNCTION_WARMUP_FAILED');
            timedOut = true;
          }
          assert.ok(now() <= deadline, 'FUNCTION_WARMUP_EXHAUSTED');
          let retryable = timedOut || [408, 503, 504].includes(response.status);
          if (response?.ok && ['completed', 'failed'].includes(body?.status)) {
            assert.ok(body.invocationId, 'FUNCTION_WARMUP_ACTIVATION_REQUIRED');
            const activation = (await scopedQuery('SELECT backend,status,status_code,result FROM fn_activations WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND activation_id=$4',
              [config.tenantId, config.workspaceId, config.functionId, body.invocationId])).rows[0];
            assert.ok(now() <= deadline, 'FUNCTION_WARMUP_EXHAUSTED');
            assert.equal(activation?.backend, 'native', 'FUNCTION_WARMUP_BACKEND_MISMATCH');
            if (body.status === 'completed' && activation.status === 'success') break;
            retryable = activation.status === 'failure' && ([408, 503, 504].includes(activation.status_code)
              || activation.result?.code === 'timeout' || [503, 504].includes(activation.result?.status));
          }
          assert.ok(retryable, 'FUNCTION_WARMUP_FAILED');
          await (dependencies.delay ?? delay)(Math.min(1000, Math.max(0, deadline - now())));
        }
      } finally { warmup.durationMs = now() - started; }
      steps['warm-function'] = 'passed';
      const baseline = (await scopedQuery('SELECT activation_id FROM fn_activations WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3',
        [config.tenantId, config.workspaceId, config.functionId])).rows.map(row => row.activation_id);
      step('native');
      report.native = await run(config.nativeFlowId, 'native');
      steps.native = 'passed';
      step('activation');
      const activation = (await scopedQuery("SELECT activation_id FROM fn_activations WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 AND NOT (activation_id = ANY($4::text[])) AND status='success'",
        [config.tenantId, config.workspaceId, config.functionId, baseline])).rows;
      assert.equal(activation.length, 1, 'NEW_FUNCTION_ACTIVATION_REQUIRED');
      report.activationId = activation[0].activation_id;
      steps.activation = 'passed';
    }
    if (rehearsal) {
      step('native-refused');
      report.nativeRefused = await nativeRefused();
      steps['native-refused'] = 'passed';
    }
    if (nativeOnly) {
      step('refused');
      const path = `/v1/flows/workspaces/${encodeURIComponent(config.workspaceId)}/flows/${encodeURIComponent(config.refusedFlowId)}/executions`;
      const executionRows = async () => (await pool.query(`SELECT execution_id FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3
        UNION SELECT execution_id FROM flow_native_runs WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 ORDER BY execution_id`, [config.tenantId, config.workspaceId, config.refusedFlowId])).rows;
      const control = await store.getLatestVersion({ ...config, flowId: config.refusedFlowId, includeDefinition: true });
      const unsupported = control?.definition?.nodes?.filter(node => !NATIVE_NODE_KINDS.includes(node.type)
        || (node.type === 'sub-flow' && !/^sha256:[a-f0-9]{64}$/.test(node.compiledPlanHash ?? ''))) ?? [];
      assert.ok(unsupported.length, 'CONTROL_UNSUPPORTED_NODE_REQUIRED');
      const before = await executionRows();
      const response = await (dependencies.fetch ?? fetch)(new URL(path, origin), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: `Bearer ${env.FLOW_ALPHA_API_TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(response.status, 422, 'UNSUPPORTED_FLOW_MUST_BE_REFUSED');
      const body = await response.json();
      assert.equal(body.code, 'NATIVE_DEFINITION_REJECTED');
      const message = body.message ?? body.reason ?? body.error ?? '';
      const node = unsupported.find(node => message === `Unsupported node: ${node.id}` || message.startsWith(`Unsupported node: ${node.id} (`));
      assert.ok(node, 'REFUSAL_NODE_REQUIRED');
      assert.deepEqual(await executionRows(), before, 'REFUSED_FLOW_STARTED');
      report.refused = { status: 422, code: body.code, nodeId: node.id, executionCreated: false };
      steps.refused = 'passed';
      step('list');
      const listed = await request(`/v1/flows/workspaces/${encodeURIComponent(config.workspaceId)}/flows/${encodeURIComponent(config.nativeFlowId)}/executions`);
      assert.ok((listed.items ?? listed).some(row => row.executionId === report.native.executionId), 'NATIVE_EXECUTION_NOT_LISTED');
      report.listed = true;
      const after = (await pool.query('SELECT record FROM flow_native_cohort_versions ORDER BY version DESC LIMIT 1')).rows[0]?.record;
      assert.deepEqual(after, active, 'COHORT_CHANGED');
      steps.list = 'passed';
    } else {
      step('temporal');
      report.temporal = await run(config.refusedFlowId, 'temporal');
      steps.temporal = 'passed';
    }
  } catch (error) {
    options.onFailure?.();
    const code = currentStep === 'native-refused'
      ? (nativeRefusedCodes.has(error?.nativeRefusedCode) ? error.nativeRefusedCode : 'CHECK_FAILED') : 'STEP_FAILED';
    primaryError = rehearsal ? new Error(`FLOW_REHEARSAL_FAILED:${currentStep}:${code}`) : error;
    steps[currentStep] = 'failed';
  } finally {
    const cleanupErrors = [];
    if (selected && nativeOnly && !knativeAvailable) {
      step('restore-selection');
      report.functionSelection.retainedReason = 'Knative is disabled; native is the only available backend';
      report.functionSelection.restored = 'native';
      steps['restore-selection'] = 'passed';
    } else if (selected) {
      step('restore-selection');
      try {
        const restored = await select({ backend: previousSelection.backend, targetMode: 'wasm', generation: Number(selected.generation) });
        assert.equal(restored.backend, previousSelection.backend, 'FUNCTION_SELECTION_RESTORE_MISMATCH');
        report.functionSelection.restored = restored.backend;
        steps['restore-selection'] = 'passed';
      } catch (error) { options.onFailure?.(); steps['restore-selection'] = 'failed'; cleanupErrors.push(error); }
    }
    if (cohortVersion !== undefined || rehearsal) {
      step('move-back');
      try {
        if (rehearsal && cohortVersion === undefined) {
          cohortVersion = (await pool.query('SELECT record FROM flow_native_cohort_versions ORDER BY version DESC LIMIT 1')).rows[0]?.record?.version ?? 0;
        }
        await command(cohortVersion, []);
        steps['move-back'] = 'passed';
      }
      catch (error) { steps['move-back'] = 'failed'; cleanupErrors.push(error); }
    }
    try { await pool.end(); } catch (error) { cleanupErrors.push(error); }
    if (primaryError || cleanupErrors.length) {
      if (rehearsal) {
        const error = primaryError ?? new Error('FLOW_REHEARSAL_FAILED:move-back:STEP_FAILED');
        error.report = flowRehearsalEvidence(report, false);
        throw error;
      }
      const error = primaryError && !cleanupErrors.length ? primaryError
        : new AggregateError([primaryError, ...cleanupErrors].filter(Boolean),
          [primaryError?.message, ...cleanupErrors.map(error => `Cleanup failed: ${error.message}`)].filter(Boolean).join('; '), { cause: primaryError });
      error.report = report;
      throw error;
    }
  }
  if (rehearsal) {
    const evidence = flowRehearsalEvidence(report);
    if (!options.inMemory) {
      await writeFile(config.evidencePath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    }
    return evidence;
  }
  if (nativeOnly) {
    const evidence = flowNativeEvidence(report);
    if (!options.inMemory) await writeFile(config.evidencePath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    return evidence;
  }
  if (!options.inMemory) await (dependencies.writeFlowEvidence ?? writeFlowEvidence)(config.evidencePath, report);
  return report;
}
