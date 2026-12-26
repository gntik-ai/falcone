import { readFile } from 'node:fs/promises';
import { buildJobConfig, createBuildJob, deleteBuildJob, getBuildJob, jobOutcome } from './job.mjs';
import { claimQueuedBuilds, requeueBuild, clearCleanup, failBuild, openBuilds, pendingCleanups, sourceDigestOf, MAX_BUILDS_PER_WORKSPACE, MAX_CONCURRENT_BUILDS } from './store.mjs';

// A claimed build gets its Job within seconds; a missing Job after this grace has been lost.
const JOB_APPEARANCE_GRACE_MS = 30_000;
const TOKEN_EXPIRY_GRACE_MS = 30_000;
const MAX_QUOTA_WAIT_MS = 600_000;

// Drives builds from the database only, so a control-plane restart loses nothing: the next tick
// finds every open build, looks at its Job, and either waits, fails it as BUILDER_LOST, or starts queued ones.
export function createBuildRunner({ pool, env = process.env, request, clock = () => new Date(), log = () => {},
  graceMs = JOB_APPEARANCE_GRACE_MS, maxConcurrent = MAX_CONCURRENT_BUILDS, perWorkspace = MAX_BUILDS_PER_WORKSPACE } = {}) {
  let running = null;
  let again = false;
  let timer = null;

  async function config() {
    let caPem = env.FUNCTIONS_BUILD_UPLOAD_CA_PEM;
    if (!caPem && env.FUNCTIONS_BUILD_UPLOAD_CA_FILE) caPem = await readFile(env.FUNCTIONS_BUILD_UPLOAD_CA_FILE, 'utf8');
    return buildJobConfig(env, caPem);
  }

  // Creation and cleanup of one build's Job exclude each other across replicas (session advisory lock).
  async function withBuildLock(buildId, fn, { wait = true } = {}) {
    const client = await pool.connect();
    let broken = false;
    try {
      const key = 'hashtext($1)::bigint';
      if (wait) await client.query(`SELECT pg_advisory_lock(${key})`, [`fnbuild:${buildId}`]);
      else if (!(await client.query(`SELECT pg_try_advisory_lock(${key}) AS ok`, [`fnbuild:${buildId}`])).rows[0].ok) return;
      try { return await fn(); }
      finally {
        try { await client.query(`SELECT pg_advisory_unlock(${key})`, [`fnbuild:${buildId}`]); } catch { broken = true; }
      }
    } catch (error) { broken ||= error?.code === undefined && /connection|terminated/i.test(error?.message ?? ''); throw error; }
    finally { client.release(broken); }
  }

  async function lost(row, reason) {
    return failBuild(pool, row.build_id, { code: 'BUILDER_LOST', message: `The build did not deliver a result (${reason}). Deploy again to retry.` });
  }

  async function reconcileBuilding(row, cfg) {
    let job;
    try { job = await getBuildJob(request, row, cfg); }
    catch { return; } // The cluster cannot be asked now; the next tick asks again.
    const outcome = jobOutcome(job);
    const age = clock().getTime() - new Date(row.started_at).getTime();
    if (outcome === 'running') {
      const expired = row.upload_token_expires_at && clock().getTime() > new Date(row.upload_token_expires_at).getTime() + TOKEN_EXPIRY_GRACE_MS;
      if (expired) await lost(row, 'deadline passed'); // the cleanup obligation deletes the Job
      return;
    }
    if (outcome === 'missing' && age < graceMs) return;
    // The upload commits before the container exits, so read the row again before judging.
    const current = (await pool.query('SELECT status FROM function_builds WHERE build_id=$1', [row.build_id])).rows[0];
    if (current?.status !== 'building') return;
    await lost(row, outcome === 'missing' ? 'the Job disappeared' : `the Job ended ${outcome === 'failed' ? 'with an error' : 'without a result'}`);
  }

  async function startClaimed({ build, token }, cfg) {
    try {
      const { rows } = await pool.query('SELECT source_code FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3',
        [build.tenant_id, build.workspace_id, build.function_id]);
      const source = rows[0]?.source_code;
      if (source == null || sourceDigestOf(source) !== build.source_digest) {
        await failBuild(pool, build.build_id, { code: 'SUPERSEDED', message: 'The Function source changed before this build started.' });
        return;
      }
      await withBuildLock(build.build_id, async () => {
        // Under the lock, so a supersession that already queued cleanup is seen before any Job exists.
        const current = (await pool.query('SELECT status, cleanup_pending FROM function_builds WHERE build_id=$1', [build.build_id])).rows[0];
        if (current?.status !== 'building' || current.cleanup_pending) return;
        await createBuildJob(request, build, source, token, cfg);
      });
    } catch (error) {
      log('function build could not start', build.build_id, error?.code ?? error?.message);
      if (error?.jobQuotaRejected) {
        if (build.quota_refused_at && clock().getTime() - new Date(build.quota_refused_at).getTime() >= MAX_QUOTA_WAIT_MS) {
          await failBuild(pool, build.build_id, { code: 'BUILDER_BUSY', message: 'Build capacity was unavailable for ten minutes. Deploy again to retry.' });
        } else await requeueBuild(pool, build.build_id, clock());
        return;
      }
      await failBuild(pool, build.build_id, { code: 'BUILDER_UNAVAILABLE', message: 'The build could not be started. Deploy again to retry.' });
    }
  }

  // Deletes the Job of every completed build that still owes it, and releases the obligation only once the
  // cluster confirms the Job is gone. A failed DELETE or a restart leaves the obligation for the next tick.
  async function cleanup(cfg) {
    for (const row of await pendingCleanups(pool)) {
      try {
        // A Job creation in flight (any replica) holds the lock: skip, keep the obligation and the capacity.
        await withBuildLock(row.build_id, async () => {
          await deleteBuildJob(request, row, cfg);
          if (await getBuildJob(request, row, cfg) == null) await clearCleanup(pool, row.build_id);
        }, { wait: false });
      } catch (error) { log('function build cleanup will be retried', row.build_id, error?.code ?? error?.message); }
    }
  }

  async function runOnce() {
    const open = await openBuilds(pool);
    let cfg;
    try { cfg = await config(); }
    catch (error) {
      if (!open.length) return;
      log('function build configuration is incomplete', error?.code);
      for (const row of open.filter(r => r.status === 'queued')) {
        const invalid = error?.code === 'BUILD_CONFIG_INVALID';
        await failBuild(pool, row.build_id, invalid
          ? { code: 'BUILD_CONFIG_INVALID', message: 'The source-build settings of this installation are invalid.' }
          : { code: 'BUILDER_UNAVAILABLE', message: 'Source builds are not configured on this installation.' });
      }
      return;
    }
    for (const row of open.filter(r => r.status === 'queued')) {
      if (row.quota_refused_at && clock().getTime() - new Date(row.quota_refused_at).getTime() >= MAX_QUOTA_WAIT_MS) {
        await failBuild(pool, row.build_id, { onlyQueued: true, code: 'BUILDER_BUSY', message: 'Build capacity was unavailable for ten minutes. Deploy again to retry.' });
      }
    }
    await cleanup(cfg);
    for (const row of open.filter(r => r.status === 'building')) await reconcileBuilding(row, cfg);
    await cleanup(cfg);
    for (const claimed of await claimQueuedBuilds(pool, { maxConcurrent, perWorkspace, now: clock })) await startClaimed(claimed, cfg);
  }

  // Ticks never overlap in one process; a kick during a tick schedules exactly one more.
  async function tick() {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await runOnce(); } catch (error) { log('function build tick failed', error?.code ?? error?.message); }
      } while (again);
    })().finally(() => { running = null; });
    return running;
  }

  return {
    tick,
    kick: tick,
    // Superseded builds already carry their cleanup obligation; a tick acts on it now.
    cancel() { return tick(); },
    start(intervalMs = 5000) {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      return timer;
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

// The process-wide runner, set once at startup when source builds are enabled.
let active = null;
export const setActiveBuildRunner = runner => { active = runner; };
export const activeBuildRunner = () => active;
