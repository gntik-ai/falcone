// Takes a successful build into service. While a previous version answers, the build is "preparing":
// the route does not move until the workers of the pool say they have prepared the new component
// (falcone-serverless #546, POST /v1/components). Everything needed is in the build row, so a restarted
// control plane, or a second one, takes the work up again; the deciding step runs under the Function lock.
import { functionsPoolFor } from '../synchronous-native-invoke.mjs';
import { createDispatcherTokenSource, readNativeDispatcherConfig } from '../serverless-native-dispatch.mjs';
import { createActiveRevisionBinding } from '../functions-api/revisions/active-binding.mjs';
import { selectComponents } from '../functions-api/revisions/component-list.mjs';
import { createRevisionRouteStore } from '../revision-route-store.mjs';
import { setActiveFnActionVersion } from '../tenant-store.mjs';
import { changeFunction, newBuildId, routedRevisionId } from './store.mjs';

export const PREPARE_GRACE_MS = 120_000;
export const PREPARE_LIMIT_MS = 600_000;
const ASK_TIMEOUT_MS = 5_000;
const FAILURE_MESSAGES = {
  artifact_signature_invalid: 'The worker did not accept the signature of this version (artifact_signature_invalid).',
  artifact_unavailable: 'The worker cannot read the component of this version (artifact_unavailable).',
  artifact_rejected: 'The worker rejected the component of this version as invalid (artifact_rejected). Change the code and deploy again.',
  compile_failed: 'The worker could not compile this version (compile_failed). Deploy again to retry.',
};
const POOL_FULL = { code: 'POOL_FULL', message: 'This version does not fit in the Functions pool: what must stay there already uses its size limit. Delete Functions you no longer need, or ask the administrator to raise the limit.' };
const TIMED_OUT = { code: 'PREPARE_TIMEOUT', message: 'No worker confirmed this version within ten minutes. Deploy again to retry.' };

const scopeOf = row => ({ tenantId: row.tenant_id, workspaceId: row.workspace_id, functionId: row.function_id });
const revisionScope = scope => ({ tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.functionId });

// Does a version of this locked Function answer today, and from where?
export async function servingState(client, scope, action) {
  const routed = await routedRevisionId(client, scope);
  const selection = (await client.query('SELECT backend FROM function_backend_selections WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3',
    [scope.tenantId, scope.workspaceId, scope.functionId])).rows[0]?.backend ?? 'knative';
  const native = selection === 'native';
  return { routed, native, routedNative: native && routed !== null,
    answers: native ? routed !== null : Boolean(action?.ksvc_name) };
}

// The pool this workspace's workers are asked at; null when nothing can be asked (no pool runs it).
async function workerTarget(env, scope) {
  let config;
  try { config = readNativeDispatcherConfig(env); } catch { return null; }
  const pool = config && await functionsPoolFor(env, scope);
  if (!pool) return null;
  return { url: pool.workerUrl ?? config.workerUrl, identity: { ...config.identity, audience: pool.audience ?? config.identity.audience } };
}

const DEFINITION_CHANGED = { code: 'DEFINITION_CHANGED', message: 'The code or settings of the Function changed before this version was ready. Deploy again.' };

// The versions that hold exactly what the Function is defined as now: code and every setting a rollback
// restores. The latest-version counter says nothing here, a rollback does not lower it. Among equal ones:
// the version of the latest build (what was last deployed or rolled back to), then the active one.
// null for a Function with no kept versions, which has nothing to compare.
async function definedVersions(client, scope) {
  const kept = (await client.query('SELECT 1 FROM fn_action_versions WHERE resource_id=$1 AND tenant_id=$2 LIMIT 1',
    [scope.functionId, scope.tenantId])).rows.length > 0;
  if (!kept) return null;
  return (await client.query(`SELECT v.version_id, v.version_number FROM fn_action_versions v
    JOIN fn_actions a ON a.resource_id=v.resource_id AND a.tenant_id=v.tenant_id
    WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.resource_id=$3
      AND (v.source_code, v.runtime, v.entrypoint, v.parameters, v.memory_mb, v.timeout_ms, v.plain_settings, v.secret_refs, v.allowed_hosts)
        IS NOT DISTINCT FROM (a.source_code, a.runtime, a.entrypoint, a.parameters, a.memory_mb, a.timeout_ms, a.plain_settings, a.secret_refs, a.allowed_hosts)
    ORDER BY (v.version_id IS NOT DISTINCT FROM (SELECT b.version_id FROM function_builds b
        WHERE b.tenant_id=$1 AND b.workspace_id=$2 AND b.function_id=$3 ORDER BY b.created_at DESC, b.build_id DESC LIMIT 1)) DESC,
      (v.status='active') DESC, v.version_number DESC`,
  [scope.tenantId, scope.workspaceId, scope.functionId])).rows;
}

// Is the version this build was made for still the definition? Builds queued without one have nothing to compare.
async function stillDefined(client, build) {
  if (!build.version_id) return true;
  const versions = await definedVersions(client, scopeOf(build));
  return versions === null || versions.some(version => version.version_id === build.version_id);
}

// The active version keeps answering while a newer definition or build waits behind it, or after that one
// failed. Restoring it is then a real change: it cancels the update. A first deployment has nothing to restore.
export async function servingVersionRestorable(db, scope, versionId) {
  return (await db.query(`SELECT 1 FROM fn_action_versions v
    JOIN fn_actions a ON a.resource_id=v.resource_id AND a.tenant_id=v.tenant_id
    WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND a.resource_id=$3 AND v.version_id=$4 AND v.status='active'
      AND ((v.source_code, v.runtime, v.entrypoint, v.parameters, v.memory_mb, v.timeout_ms, v.plain_settings, v.secret_refs, v.allowed_hosts)
          IS DISTINCT FROM (a.source_code, a.runtime, a.entrypoint, a.parameters, a.memory_mb, a.timeout_ms, a.plain_settings, a.secret_refs, a.allowed_hosts)
        OR EXISTS (SELECT 1 FROM function_builds b WHERE b.tenant_id=$1 AND b.workspace_id=$2 AND b.function_id=$3
          AND b.status IN ('queued','building','preparing') AND (b.prebuilt OR b.version_id IS DISTINCT FROM v.version_id)))`,
  [scope.tenantId, scope.workspaceId, scope.functionId, versionId])).rows.length > 0;
}

// Route, engine and version status move together, inside the caller's locked transaction.
async function activate(client, build, revisionId) {
  const scope = revisionScope(scopeOf(build));
  const state = await createRevisionRouteStore(client).getRouteState(scope);
  if (!(state?.targets?.length === 1 && state.targets[0].weight === 100 && state.targets[0].revision_id === revisionId)) {
    await createActiveRevisionBinding(client).record(scope, revisionId, { expected_generation: state?.generation ?? 0 });
  }
  // The engine of a prebuilt component stays the operator's choice.
  if (!build.prebuilt) {
    await client.query(`INSERT INTO function_backend_selections (tenant_id, workspace_id, resource_id, backend, target_mode, generation, actor)
      VALUES ($1,$2,$3,'native','wasm',1,$4)
      ON CONFLICT (tenant_id, workspace_id, resource_id) DO UPDATE
      SET backend='native', target_mode='wasm', generation=function_backend_selections.generation+1, actor=$4, selected_at=NOW()`,
    [build.tenant_id, build.workspace_id, build.function_id, `build:${build.build_id}`]);
  }
  if (build.version_id) await setActiveFnActionVersion(client, build.function_id, build.version_id);
}

// Called by the upload, in its transaction and under the Function lock, once the revision is stored.
export async function publishBuild(client, env, build, action, { revisionId, artifactDigest }) {
  const scope = scopeOf(build);
  if (!await stillDefined(client, build)) throw Object.assign(new Error(DEFINITION_CHANGED.message), { code: DEFINITION_CHANGED.code, statusCode: 409 });
  const serving = await servingState(client, scope, action);
  const unchanged = serving.native && serving.routed === revisionId;
  // No native call depends on a prebuilt component while the Function is selected for Knative.
  const preparing = !unchanged && (!build.prebuilt || serving.native) && Boolean(await workerTarget(env, scope));
  // Nothing answers yet: the first version is routed at once and calls wait for it, as before.
  if (!preparing || !serving.answers) await activate(client, build, revisionId);
  await client.query(`UPDATE function_builds SET status=$2, revision_id=$3, artifact_digest=$4, cleanup_pending=NOT prebuilt,
      prepare_started_at=CASE WHEN $2='preparing' THEN NOW() END, finished_at=CASE WHEN $2='succeeded' THEN NOW() END
    WHERE build_id=$1`, [build.build_id, preparing ? 'preparing' : 'succeeded', revisionId, artifactDigest]);
}

// The prebuilt counterpart of an upload: the revision is stored unbound, and its preparation record
// belongs to the version whose code and settings are the current definition. Same transaction and lock.
export async function publishPrebuilt(client, env, scope, action, { revisionId, sourceDigest, artifactDigest, requestedBy = null }) {
  const versions = await definedVersions(client, scope);
  const version = versions?.[0];
  if (versions && !version) {
    throw Object.assign(new Error('No version of this Function matches its current code and settings. Deploy it again.'),
      { code: DEFINITION_CHANGED.code, statusCode: 409 });
  }
  const build = (await client.query(`INSERT INTO function_builds
    (build_id, tenant_id, workspace_id, function_id, language, source_digest, entrypoint, status, requested_by, version_id, version_number, prebuilt, created_at)
    VALUES ($1,$2,$3,$4,'python',$5,$6,'queued',$7,$8,$9,TRUE,clock_timestamp()) RETURNING *`,
  [newBuildId(), scope.tenantId, scope.workspaceId, scope.functionId, sourceDigest, action.entrypoint,
    requestedBy, version?.version_id ?? null, version?.version_number ?? null])).rows[0];
  await publishBuild(client, env, build, action, { revisionId, artifactDigest });
}

// The one step that ends a preparation. outcome is { activate: true } or { code, message, byWorker }.
async function finish(pool, buildId, scope, outcome) {
  return changeFunction(pool, scope, async (client, action) => {
    const build = (await client.query('SELECT * FROM function_builds WHERE build_id=$1 FOR UPDATE', [buildId])).rows[0];
    if (build?.status !== 'preparing') return false; // Superseded, deleted or already finished elsewhere.
    const newer = (await client.query(`SELECT 1 FROM function_builds b JOIN function_builds mine ON mine.build_id=$1
      WHERE b.tenant_id=mine.tenant_id AND b.workspace_id=mine.workspace_id AND b.function_id=mine.function_id
        AND b.created_at > mine.created_at LIMIT 1`, [buildId])).rows.length > 0;
    const serving = action ? await servingState(client, scope, action) : null;
    // A first deployment is already routed while it is prepared.
    const first = serving?.native === true && serving.routed === build.revision_id;
    let failure = outcome.activate ? null : outcome;
    if (!action || action.lifecycle_status === 'deletion_pending') failure = { code: 'FUNCTION_DELETED', message: 'The Function was deleted.' };
    else if (newer && !first) failure = { code: 'SUPERSEDED', message: 'A newer deployment replaced this build before it finished.' };
    // Calls of a first deployment are answered as before; only a worker's "failed" ends it.
    else if (failure && first && !failure.byWorker) failure = null;
    else if (!failure && !first && !await stillDefined(client, build)) failure = DEFINITION_CHANGED;
    if (!failure) {
      if (!first) await activate(client, build, build.revision_id);
      await client.query(`UPDATE function_builds SET status='succeeded', finished_at=NOW() WHERE build_id=$1`, [buildId]);
      return true;
    }
    if (first && action.lifecycle_status !== 'deletion_pending') {
      const target = revisionScope(scope);
      const store = createRevisionRouteStore(client);
      const state = await store.getRouteState(target);
      await store.compareAndSetRoute(target, { expected_generation: state.generation, targets: [], cross_mode_opt_in: false });
      await client.query(`UPDATE fn_action_versions SET status='historical', updated_at=NOW() WHERE resource_id=$1 AND status='active'`, [scope.functionId]);
    }
    await client.query(`UPDATE function_builds SET status='failed', code=$2, message=$3, finished_at=NOW() WHERE build_id=$1`,
      [buildId, failure.code, failure.message]);
    return true;
  });
}

function withTimeout(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const podReady = pod => !pod.metadata?.deletionTimestamp && Boolean(pod.status?.podIP)
  && pod.status.conditions?.some(condition => condition.type === 'Ready' && condition.status === 'True');

// The list is complete only when the Kubernetes API named the ready pods of the pool's Deployment
// (name = Service name = app.kubernetes.io/name). A Service or an address proves nothing about the others.
export async function listWorkers(workerUrl, request, timeoutMs = ASK_TIMEOUT_MS) {
  const service = new URL('/v1/components', workerUrl);
  const match = service.protocol === 'http:' && /^([a-z0-9-]+)\.([a-z0-9-]+)\.svc(?:\.cluster\.local)?$/.exec(service.hostname);
  if (match && request) {
    const [, name, namespace] = match;
    try {
      const { body } = await withTimeout(request('GET',
        `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`app.kubernetes.io/name=${name}`)}`), timeoutMs);
      const pods = (body?.items ?? []).filter(pod => podReady(pod)
        && pod.metadata?.ownerReferences?.some(owner => owner.kind === 'ReplicaSet' && owner.name.startsWith(`${name}-`)));
      if (pods.length) {
        return { complete: true, urls: pods.map(pod => {
          const port = pod.spec?.containers?.flatMap(container => container.ports ?? []).find(item => item.name === 'execute')?.containerPort
            ?? (service.port || 80);
          const address = pod.status.podIP.includes(':') ? `[${pod.status.podIP}]` : pod.status.podIP;
          return `http://${address}:${port}/v1/components`;
        }) };
      }
    } catch { /* Denied or unreachable: the list stays incomplete. */ }
  }
  return { complete: false, urls: [service.href] };
}

// state is ready, preparing, unknown or failed as the worker says; older for a worker without the
// question; anything else is no answer and never activates.
async function askWorker(url, token, digest, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: '1', type: 'component_status', digests: [digest] }),
    });
    if (response.status === 404 || response.status === 405) return { state: 'older' };
    if (response.status !== 200) return { state: 'refused' };
    const body = await response.json();
    const [component] = body?.version === '1' && body.type === 'component_status' && body.components?.length === 1 ? body.components : [];
    if (component?.digest !== digest || !['ready', 'preparing', 'unknown', 'failed'].includes(component.state)) return { state: 'invalid' };
    if (component.state === 'failed') return Object.hasOwn(FAILURE_MESSAGES, component.reason) ? component : { state: 'invalid' };
    return component.reason === undefined ? component : { state: 'invalid' };
  } catch { return { state: 'unreachable' }; }
}

export function decide(answers, complete, ageMs) {
  const failed = answers.find(answer => answer.state === 'failed');
  if (failed) return { code: failed.reason.toUpperCase(), message: FAILURE_MESSAGES[failed.reason], byWorker: true };
  const all = (...states) => answers.length > 0 && answers.every(answer => states.includes(answer.state));
  if (all('older') || (complete && all('ready', 'older')) || (ageMs >= PREPARE_GRACE_MS && all('ready', 'preparing', 'older'))) return { activate: true };
  return ageMs >= PREPARE_LIMIT_MS ? TIMED_OUT : null;
}

export function createPreparer({ pool, env = process.env, request = null, fetchImpl = fetch, objects, clock = () => new Date(),
  log = () => {}, askTimeoutMs = ASK_TIMEOUT_MS } = {}) {
  let running = null;
  let again = false;
  let timer = null;
  const tokens = new Map();

  async function outcomeOf(build) {
    const scope = scopeOf(build);
    const age = clock().getTime() - new Date(build.prepare_started_at).getTime();
    const target = await workerTarget(env, scope);
    if (!target) return decide([], false, age);
    // A version that does not fit in the pool never reaches a worker.
    try {
      if (await routedRevisionId(pool, scope) !== build.revision_id) {
        const { omittedRevisions } = await selectComponents(pool, scope, { env, objects });
        if (omittedRevisions.has(build.revision_id)) return POOL_FULL;
      }
    } catch (error) { log('function preparation could not size the pool', build.build_id, error?.code ?? error?.message); }
    const workers = await listWorkers(target.url, request, askTimeoutMs);
    let token;
    try {
      const key = JSON.stringify([target.identity.audience, target.identity.clientId]);
      if (!tokens.has(key)) tokens.set(key, createDispatcherTokenSource(target.identity, fetchImpl));
      token = await tokens.get(key)();
    } catch { return decide([], false, age); }
    const answers = await Promise.all(workers.urls.map(url => askWorker(url, token, build.artifact_digest, fetchImpl, askTimeoutMs)));
    return decide(answers, workers.complete, age);
  }

  async function runOnce() {
    const { rows } = await pool.query(`SELECT * FROM function_builds WHERE status='preparing' ORDER BY prepare_started_at, build_id`);
    await Promise.all(rows.map(async build => {
      try {
        const outcome = await outcomeOf(build);
        if (outcome) await finish(pool, build.build_id, scopeOf(build), outcome);
      } catch (error) { log('function preparation will be retried', build.build_id, error?.code ?? error?.message); }
    }));
  }

  // Ticks never overlap in one process; a kick during a tick schedules exactly one more.
  async function tick() {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await runOnce(); } catch (error) { log('function preparation tick failed', error?.code ?? error?.message); }
      } while (again);
    })().finally(() => { running = null; });
    return running;
  }

  return {
    tick,
    start(intervalMs = 2000) {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      return timer;
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

// The process-wide preparer, set once at startup when source builds are enabled.
let active = null;
export const setActivePreparer = preparer => { active = preparer; };
export const activePreparer = () => active;
