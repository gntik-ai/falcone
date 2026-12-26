import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createActiveRevisionBinding, ActiveRevisionNotFound } from '../functions-api/revisions/active-binding.mjs';

// Builder deadline (Job activeDeadlineSeconds) plus a short margin for the final upload.
export const BUILD_DEADLINE_SECONDS = 420;
export const MAX_CONCURRENT_BUILDS = 2;
export const MAX_BUILDS_PER_WORKSPACE = 1;
const CLAIM_LOCK = 'function-builds-claim';

export const sha256Hex = value => createHash('sha256').update(value).digest('hex');
export const sourceDigestOf = source => `sha256:${sha256Hex(Buffer.from(source, 'utf8'))}`;
export const newBuildId = () => `bld_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
export const jobNameFor = buildId => `fnbuild-${buildId.replace(/^bld_/, '')}`;
export const newUploadToken = () => randomBytes(32).toString('base64url');

export function buildOut(row, servingRevisionId = null, knativeServing = false) {
  return {
    buildId: row.build_id, functionId: row.function_id, language: row.language, status: row.status,
    sourceDigest: row.source_digest, entrypoint: row.entrypoint,
    code: row.code ?? null, message: row.message ?? null, line: row.line ?? null,
    revisionId: row.revision_id ?? null,
    createdAt: row.created_at, startedAt: row.started_at ?? null, finishedAt: row.finished_at ?? null,
    previousVersionServing: row.status !== 'succeeded' && (servingRevisionId != null || knativeServing),
  };
}


// A Pool needs its own connection for a transaction; a client that is already checked out (the
// Function secret lock hands one to fnDeploy) or a bare client runs the transaction itself.
async function inTransaction(db, work) {
  const pooled = typeof db.connect === 'function' && typeof db.release !== 'function' && 'totalCount' in db;
  const client = pooled ? await db.connect() : db;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { if (pooled) client.release(); }
}

const scopeArgs = scope => [scope.tenantId, scope.workspaceId, scope.functionId];

// Queues one build and supersedes every unfinished build of the same Function. Returns the new row
// and the superseded rows whose Jobs must be deleted by the caller.
export async function createBuild(pool, scope, { sourceDigest, entrypoint, language = 'python', requestedBy = null, environment = {}, timeoutMs = 60000, memoryMb = 256 }) {
  return inTransaction(pool, async (client) => {
    const superseded = (await client.query(`UPDATE function_builds
      SET status='failed', code='SUPERSEDED', message='A newer deployment replaced this build before it finished.',
          finished_at=NOW(), upload_token_hash=NULL, cleanup_pending=(status='building')
      WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND status IN ('queued','building') RETURNING *`,
    scopeArgs(scope))).rows;
    const row = (await client.query(`INSERT INTO function_builds
      (build_id, tenant_id, workspace_id, function_id, language, source_digest, entrypoint, status, requested_by, environment, timeout_ms, memory_mb)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8,$9,$10,$11) RETURNING *`,
    [newBuildId(), ...scopeArgs(scope), language, sourceDigest, entrypoint, requestedBy, JSON.stringify(environment), timeoutMs, memoryMb])).rows[0];
    return { build: row, superseded };
  });
}

export async function listBuilds(pool, scope, limit = 20) {
  const { rows } = await pool.query(`SELECT * FROM function_builds
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 ORDER BY created_at DESC, build_id DESC LIMIT $4`,
  [...scopeArgs(scope), limit]);
  return rows;
}

export async function getBuild(pool, scope, buildId) {
  const { rows } = await pool.query(`SELECT * FROM function_builds
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND build_id=$4`, [...scopeArgs(scope), buildId]);
  return rows[0] ?? null;
}

// The revision the Function actually serves: the scoped active binding, whatever published it.
export async function servingRevisionId(pool, scope) {
  try {
    return (await createActiveRevisionBinding(pool).read({ tenant_id: scope.tenantId, workspace_id: scope.workspaceId, function_id: scope.functionId })).revision_id;
  } catch (error) {
    if (error instanceof ActiveRevisionNotFound) return null;
    throw error;
  }
}

// The upload route has no caller identity: the build id is the lookup key and the token is the proof.
export async function getBuildById(db, buildId) {
  const { rows } = await db.query('SELECT * FROM function_builds WHERE build_id=$1', [buildId]);
  return rows[0] ?? null;
}

// Completed builds whose Job may still run; each keeps its capacity until the runner confirms the Job is gone.
export async function pendingCleanups(pool) {
  return (await pool.query(`SELECT * FROM function_builds WHERE cleanup_pending ORDER BY created_at`)).rows;
}

export async function clearCleanup(pool, buildId) {
  await pool.query('UPDATE function_builds SET cleanup_pending=FALSE WHERE build_id=$1', [buildId]);
}

export async function openBuilds(pool) {
  return (await pool.query(`SELECT * FROM function_builds WHERE status IN ('queued','building') ORDER BY created_at`)).rows;
}

// Moves queued builds to building while respecting both limits. The advisory lock makes the count and
// the update one decision across control-plane replicas. Each claimed build gets a fresh token.
export async function claimQueuedBuilds(pool, { maxConcurrent = MAX_CONCURRENT_BUILDS, perWorkspace = MAX_BUILDS_PER_WORKSPACE, now = () => new Date() } = {}) {
  const claimed = [];
  return inTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [CLAIM_LOCK]);
    const running = (await client.query(`SELECT tenant_id, workspace_id FROM function_builds WHERE status='building' OR cleanup_pending`)).rows;
    const queued = (await client.query(`SELECT * FROM function_builds WHERE status='queued' ORDER BY created_at, build_id`)).rows;
    const perScope = new Map();
    const key = row => `${row.tenant_id}\0${row.workspace_id}`;
    for (const row of running) perScope.set(key(row), (perScope.get(key(row)) ?? 0) + 1);
    let total = running.length;
    for (const row of queued) {
      if (total >= maxConcurrent) break;
      if ((perScope.get(key(row)) ?? 0) >= perWorkspace) continue;
      const token = newUploadToken();
      const started = now();
      const expires = new Date(started.getTime() + BUILD_DEADLINE_SECONDS * 1000);
      const updated = (await client.query(`UPDATE function_builds SET status='building', started_at=$2, job_name=$3,
          upload_token_hash=$4, upload_token_expires_at=$5, upload_token_used_at=NULL
        WHERE build_id=$1 AND status='queued' RETURNING *`,
      [row.build_id, started, jobNameFor(row.build_id), sha256Hex(token), expires])).rows[0];
      if (!updated) continue;
      total += 1;
      perScope.set(key(row), (perScope.get(key(row)) ?? 0) + 1);
      claimed.push({ build: updated, token });
    }
    return claimed;
  });
}

// A refused Job never existed, so retry without retaining capacity or an upload token.
export async function requeueBuild(db, buildId, refusedAt = new Date()) {
  await db.query(`UPDATE function_builds SET status='queued', quota_refused_at=COALESCE(quota_refused_at, $2), started_at=NULL, job_name=NULL,
      upload_token_hash=NULL, upload_token_expires_at=NULL, upload_token_used_at=NULL
    WHERE build_id=$1 AND status='building' AND NOT cleanup_pending`, [buildId, refusedAt]);
}

// Terminal failure; only an unfinished build can fail, so a published build is never overwritten.
export async function failBuild(db, buildId, { code, message, line = null, onlyQueued = false }) {
  const { rows } = await db.query(`UPDATE function_builds SET status='failed', code=$2, message=$3, line=$4,
      finished_at=NOW(), upload_token_hash=NULL, cleanup_pending=(status='building')
    WHERE build_id=$1 AND status IN ('queued','building') AND (NOT $5::boolean OR status='queued') RETURNING *`,
  [buildId, String(code).slice(0, 64), String(message ?? '').slice(0, 2000), Number.isSafeInteger(line) && line > 0 ? line : null, onlyQueued]);
  return rows[0] ?? null;
}

// Marks the one-time token as used. Succeeds once, only while the build is building and the token is
// unexpired. The hash comparison is constant-time and runs for unknown builds too.
export function tokenMatches(row, token) {
  const expected = Buffer.from(row?.upload_token_hash ?? '0'.repeat(64), 'hex');
  const given = Buffer.from(sha256Hex(String(token ?? '')), 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given) && Boolean(row?.upload_token_hash);
}
