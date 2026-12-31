import { recordFunctionCall } from './metrics-registry.mjs';
// Function calls with responseMode "accepted" (issue #2435). The call is written to the database before
// it is answered; any control plane then claims it, sends it at most once and records how it ended.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { createActivationAcceptanceStore } from './src/adapters/postgres/activation-acceptance-store.mjs';
import { dispatchPinnedNative, functionsPoolFor } from './synchronous-native-invoke.mjs';
import { invokeKnative, waitKnativeRevisionReady, ksvcHost } from './function-executor.mjs';
import { FUNCTION_DELETED, inTransaction, setActivationScope, writeCallEnd } from './function-background-store.mjs';

export const MAX_WAITING_PER_WORKSPACE = 1000;
export const WAIT_LIMIT_MS = 600_000;
export const IDEMPOTENCY_WINDOW_HOURS = 24;
const MAX_IN_FLIGHT = 32;
const MAX_IN_FLIGHT_PER_WORKSPACE = 4;
const LEASE_MS = 30_000;
const RETRY_MS = 1_000;

// Why a call that waited too long was never sent.
const WAIT_REASONS = {
  busy: { type: 'POOL_FULL_TIMEOUT', message: 'The Functions pool had no free capacity' },
  starting: { type: 'VERSION_START_TIMEOUT', message: 'The version of the Function did not finish starting' },
  unavailable: { type: 'UNAVAILABLE_TIMEOUT', message: 'The platform could not reach what runs the Function' },
  key: { type: 'INPUT_KEY_CHANGED', message: 'The key that protects the waiting input changed' },
  unsent: { type: 'QUEUE_TIMEOUT', message: 'The call could not be sent' },
};
const RESULT_UNKNOWN = { kind: 'platform', type: 'RESULT_UNKNOWN',
  message: 'The call may have been sent, but no answer was recorded. It is not sent again.' };
const VERSION_REPLACED = { kind: 'platform', type: 'VERSION_REPLACED',
  message: 'The version this call was accepted with is no longer deployed.' };
const SECRET_UNAVAILABLE = { kind: 'platform', type: 'SECRET_UNAVAILABLE',
  message: 'A secret of the Function could not be read, so the Function did not run.' };

// The input key is derived from the control plane's existing master key, for this purpose only. Every
// replica has it, so a restarted or second control plane can open a waiting input.
function inputKeys(env) {
  const material = env.WEBHOOK_SIGNING_KEY;
  if (typeof material !== 'string' || !material) return null;
  return { id: env.WEBHOOK_SIGNING_KEY_ID ?? 'default',
    seal: Buffer.from(hkdfSync('sha256', material, 'falcone', 'function-background-input-v1', 32)) };
}

function sealInput(keys, activationId, input) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.seal, iv).setAAD(Buffer.from(activationId));
  const body = Buffer.concat([cipher.update(JSON.stringify(input), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function openInput(keys, activationId, sealed) {
  const decipher = createDecipheriv('aes-256-gcm', keys.seal, sealed.subarray(0, 12)).setAAD(Buffer.from(activationId));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8'));
}

// The same input gives the same digest whatever the order of its keys.
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value ?? null);

// Tells whether a repeated key came with the same input. It depends on no platform key, so that a key
// rotation within the idempotency window changes nothing. The salt is per call and the hash is slow,
// which makes guessing an input from the stored value costly.
const inputDigest = async (text, salt) => (await promisify(scrypt)(text, salt, 32)).toString('hex');

/**
 * Writes an accepted call, or finds the one already accepted under this key. Resolves only after the
 * commit. admit() runs the checks of a waiting call and returns { refusal } or { invocation, revisionId };
 * it is not asked for a repeated key.
 * Returns { accepted | replayed: { activationId, acceptedAt } }, { refusal }, { conflict } or { full }.
 */
export async function acceptBackgroundCall({ pool, env = process.env, fn, input, caller, idempotencyKey, admit,
  maxWaiting = MAX_WAITING_PER_WORKSPACE }) {
  const keys = inputKeys(env);
  if (!keys) throw Object.assign(new Error('No key protects waiting inputs'), { code: 'INPUT_KEY_UNAVAILABLE' });
  const scope = { tenant_id: fn.tenant_id, workspace_id: fn.workspace_id };
  // A key counts per workspace and Function.
  const dedupKey = idempotencyKey ? `${fn.resource_id}:${idempotencyKey}` : null;
  // Only a call with a key can be repeated, so only that one keeps a digest of its input.
  const text = dedupKey ? canonical(input) : null;
  const salt = dedupKey ? randomBytes(16).toString('hex') : null;
  const background = dedupKey ? { inputSalt: salt, inputDigest: await inputDigest(text, salt) } : {};

  const existing = async client => {
    if (!dedupKey) return null;
    await client.query(`DELETE FROM activation_dedup WHERE tenant_id=$1 AND workspace_id=$2 AND idempotency_key=$3
      AND created_at <= NOW() - make_interval(hours => $4)`,
    [scope.tenant_id, scope.workspace_id, dedupKey, IDEMPOTENCY_WINDOW_HOURS]);
    const row = (await client.query(`SELECT a.activation_id, a.started_at, a.payload FROM activation_dedup d
      JOIN fn_activations a ON a.tenant_id=d.tenant_id AND a.workspace_id=d.workspace_id AND a.activation_id=d.activation_id
      WHERE d.tenant_id=$1 AND d.workspace_id=$2 AND d.idempotency_key=$3`,
    [scope.tenant_id, scope.workspace_id, dedupKey])).rows[0];
    if (!row) return null;
    const first = row.payload?.background;
    return first?.inputSalt && first.inputDigest === await inputDigest(text, first.inputSalt)
      ? { replayed: { activationId: row.activation_id, acceptedAt: row.started_at.toISOString() } }
      : { conflict: true };
  };

  // A repeated key is answered before the checks, which may refuse a new call by now.
  const found = await inTransaction(pool, async client => {
    await setActivationScope(client, scope.tenant_id, scope.workspace_id);
    return existing(client);
  });
  if (found) return found;
  const admitted = await admit();
  if (admitted.refusal) return admitted;

  const activationId = `act_${randomUUID().slice(0, 12)}`;
  const acceptedAt = new Date().toISOString();
  const early = await createActivationAcceptanceStore(pool).accept({
    ...scope, activation_id: activationId, idempotency_key: dedupKey,
    payload: { background },
    row: { resource_id: fn.resource_id, backend: admitted.invocation.backend, started_at: acceptedAt,
      call_metadata: JSON.stringify({ caller, ...(admitted.revisionId ? { revisionId: admitted.revisionId } : {}) }) },
  }, {
    // One acceptance at a time per workspace, so the limit and the key are exact across replicas.
    before: async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`fn-background:${scope.workspace_id}`]);
      const repeated = await existing(client);
      if (repeated) return repeated;
      // A call keeps its place until it ends: one that is being sent may still be refused and wait again.
      const { rows } = await client.query(`SELECT count(*)::int AS waiting FROM function_background_calls
        WHERE workspace_id=$1 AND closed_at IS NULL`, [scope.workspace_id]);
      return rows[0].waiting >= maxWaiting ? { full: true } : undefined;
    },
    after: client => client.query(`INSERT INTO function_background_calls
      (activation_id, tenant_id, workspace_id, function_id, input_key_id, input_sealed, invocation)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [activationId, scope.tenant_id, scope.workspace_id, fn.resource_id, keys.id,
      sealInput(keys, activationId, input), JSON.stringify(admitted.invocation)]),
  });
  return early ?? { accepted: { activationId, acceptedAt } };
}

/**
 * The control plane's copy of the work: claims waiting calls, one claim per call, and runs them.
 * context holds what a dispatch needs (env, knativeRuntime and the injectable seams of the handlers).
 */
export function createBackgroundRunner({ pool, context = {}, log = () => {}, maxInFlight = MAX_IN_FLIGHT,
  maxPerWorkspace = MAX_IN_FLIGHT_PER_WORKSPACE, leaseMs = LEASE_MS, retryMs = RETRY_MS, waitLimitMs = WAIT_LIMIT_MS } = {}) {
  const env = context.env ?? process.env;
  const owner = randomUUID();
  const running = new Map();
  let timer = null;
  let heartbeat = null;
  let ticking = null;
  let again = false;
  let stopped = false;

  // Changes a call only while this process still owns it; a call another one took over stays theirs.
  const owned = (row, work) => inTransaction(pool, async client => {
    const current = (await client.query(`SELECT * FROM function_background_calls
      WHERE activation_id=$1 AND claimed_by=$2 AND closed_at IS NULL FOR UPDATE`, [row.activation_id, owner])).rows[0];
    if (!current) return false;
    await setActivationScope(client, current.tenant_id, current.workspace_id);
    return (await work(client, current)) !== false;
  });

  // The end of the call and the removal of its input commit together.
  const finish = async (row, end) => {
    const committed = await owned(row, async (client, current) => {
      await writeCallEnd(client, current, end);
      // The record of a deleted Function's call is found only through this row, so the row stays.
      const { rows } = await client.query(`SELECT 1 FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3
        AND lifecycle_status IS DISTINCT FROM 'deletion_pending'`, [current.tenant_id, current.workspace_id, current.function_id]);
      if (!rows.length) {
        // A call that did not start loses its send mark: nothing of it reached a worker.
        await client.query(`UPDATE function_background_calls SET closed_at=clock_timestamp(), input_sealed=NULL,
          invocation=NULL, claimed_by=NULL, claim_expires_at=NULL, sent_at=CASE WHEN $2 THEN NULL ELSE sent_at END
          WHERE activation_id=$1`, [current.activation_id, end.status === 'not_started']);
      } else await client.query('DELETE FROM function_background_calls WHERE activation_id=$1', [current.activation_id]);
    });
    if (committed && JSON.parse(row.invocation ?? '{}').backend === 'native') {
      recordFunctionCall({ outcome: end.status === 'not_started' ? 'refused'
        : end.metadata?.outcome ?? 'platform', poolFull: end.error?.type === 'POOL_FULL_TIMEOUT' },
      Math.max(0, Date.now() - new Date(row.accepted_at).getTime()) / 1000);
    }
    return committed;
  };

  const notStarted = (row, reason) => {
    const { type, message } = WAIT_REASONS[reason] ?? WAIT_REASONS.unsent;
    return finish(row, { status: 'not_started',
      error: { kind: 'platform', type, message: `${message} within ${Math.round(waitLimitMs / 60000)} minutes.` } });
  };

  // What is left of the time the call may wait before it starts, by the database's clock.
  const remainingMs = async row => Number((await pool.query(`SELECT
      EXTRACT(EPOCH FROM accepted_at + make_interval(secs => $2) - clock_timestamp()) * 1000 AS remaining
    FROM function_background_calls WHERE activation_id=$1`, [row.activation_id, waitLimitMs / 1000])).rows[0]?.remaining);

  // Nothing ran: the call goes back to waiting, or ends when it has waited too long.
  async function wait(row, reason) {
    if (await remainingMs(row) <= 0) return notStarted(row, reason);
    return owned(row, async client => {
      await client.query(`UPDATE function_background_calls SET claimed_by=NULL, claim_expires_at=NULL, sent_at=NULL,
        wait_reason=$2, next_attempt_at=clock_timestamp() + make_interval(secs => $3) WHERE activation_id=$1`,
      [row.activation_id, reason, retryMs / 1000]);
      await client.query("UPDATE fn_activations SET status='accepted' WHERE activation_id=$1", [row.activation_id]);
    });
  }

  // Committed before anything is sent: from here on the call is never sent a second time by itself.
  // An expired call, and one whose Function is deleted, is not marked. The Function's row is locked first,
  // as its deletion does: a deletion that committed is seen here, and one still running is waited for.
  // Returns { startWithinMs }, the time the call still has to start, { deleted: true } or {}.
  const markSent = row => inTransaction(pool, async client => {
    const fn = (await client.query(`SELECT lifecycle_status FROM fn_actions
      WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3 FOR SHARE`,
    [row.tenant_id, row.workspace_id, row.function_id])).rows[0];
    if (!fn || fn.lifecycle_status === 'deletion_pending') return { deleted: true };
    await setActivationScope(client, row.tenant_id, row.workspace_id);
    const { rows } = await client.query(`UPDATE function_background_calls SET sent_at=clock_timestamp()
      WHERE activation_id=$1 AND claimed_by=$2 AND closed_at IS NULL AND sent_at IS NULL
        AND claim_expires_at > clock_timestamp() AND accepted_at > clock_timestamp() - make_interval(secs => $3)
      RETURNING EXTRACT(EPOCH FROM accepted_at + make_interval(secs => $3) - clock_timestamp()) * 1000 AS remaining`,
    [row.activation_id, owner, waitLimitMs / 1000]);
    if (!rows.length) return {};
    await client.query("UPDATE fn_activations SET status='running' WHERE activation_id=$1", [row.activation_id]);
    return { startWithinMs: Number(rows[0].remaining) };
  });

  // Asked right before every attempt to send: getting a token or a retry can outlast a deletion.
  const stillExists = async row => (await pool.query(`SELECT 1 FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2
      AND resource_id=$3 AND lifecycle_status IS DISTINCT FROM 'deletion_pending'`,
  [row.tenant_id, row.workspace_id, row.function_id])).rows.length > 0;

  // Returns the send of this call, or why it cannot be sent now ({ wait }) or at all ({ end }).
  async function prepare(row, fn, invocation, input) {
    if (invocation.backend === 'native') {
      if (env.FUNCTIONS_NATIVE_ALPHA !== 'true' || env.FUNCTIONS_INSTALLATION_SCOPE !== 'non-production') return { wait: 'unavailable' };
      const target = await functionsPoolFor(env, invocation.pinned.scope);
      if (!target) return { wait: 'unavailable' };
      const pinned = { ...invocation.pinned, ...(target.workerUrl ? { pool: target } : {}) };
      const native = await dispatchPinnedNative({ ...context, pool, env }, fn, pinned, row.activation_id);
      return native.refusal ? { wait: 'unavailable' }
        : { send: limits => native.invoke(input, undefined, { ...limits, recordCall: false }) };
    }
    const runtime = context.knativeRuntime;
    if (runtime && (!runtime.functionsEnabled || !runtime.canServeWorkloads(runtime.status()))) return { wait: 'unavailable' };
    // The call goes to the Revision it was accepted with, not to the Service, which a redeploy moves.
    const state = await waitKnativeRevisionReady(fn.ksvc_name, invocation.revision,
      { timeoutMs: Math.max(0, Math.min(90000, await remainingMs(row))), request: context.functionKubernetesRequest,
        probe: context.probeKnativeRevision });
    if (state === 'gone') return { end: VERSION_REPLACED };
    if (state !== 'ready') return { wait: 'starting' };
    return { send: () => (context.invokeKnative ?? invokeKnative)(ksvcHost(invocation.revision), input, {
      timeoutMs: (invocation.timeoutMs || 60000) + 30000, caller: invocation.caller,
      audience: fn.ksvc_name, tenantId: fn.tenant_id, workspaceId: fn.workspace_id }) };
  }

  async function execute(row) {
    // Claimed with the mark already set: its owner stopped between sending and recording.
    if (row.sent_at) return finish(row, { status: 'result_unknown', error: RESULT_UNKNOWN });
    const fn = (await pool.query(`SELECT * FROM fn_actions WHERE tenant_id=$1 AND workspace_id=$2 AND resource_id=$3`,
      [row.tenant_id, row.workspace_id, row.function_id])).rows[0];
    if (!fn || fn.lifecycle_status === 'deletion_pending') {
      return finish(row, { status: 'not_started', error: FUNCTION_DELETED });
    }
    if (row.expired) return notStarted(row, row.wait_reason);
    const keys = inputKeys(env);
    if (!keys || keys.id !== row.input_key_id) return wait(row, 'key');
    const invocation = JSON.parse(row.invocation);
    const prepared = await prepare(row, fn, invocation, openInput(keys, row.activation_id, row.input_sealed));
    if (prepared.wait) return wait(row, prepared.wait);
    if (prepared.end) return finish(row, { status: 'not_started', error: prepared.end });
    // A stopping control plane sends nothing new: the claim runs out and another one takes the call.
    if (stopped) return false;
    const { startWithinMs, deleted } = await markSent(row);
    if (deleted) return finish(row, { status: 'not_started', error: FUNCTION_DELETED });
    if (startWithinMs === undefined) return await remainingMs(row) <= 0 ? notStarted(row, row.wait_reason) : false;

    // Why the last attempt was not sent. Without an answer from the database it is not sent either.
    let held = null;
    const mayStart = async () => {
      try { held = await stillExists(row) ? null : 'deleted'; } catch { held = 'unavailable'; }
      return !held;
    };
    let run;
    try { run = await prepared.send({ startWithinMs, mayStart }); } catch (error) {
      log('background call ended without an answer', row.activation_id, error?.code ?? 'ERROR');
      return finish(row, { status: 'result_unknown', error: RESULT_UNKNOWN });
    }
    if (held === 'deleted') return finish(row, { status: 'not_started', error: FUNCTION_DELETED });
    if (held) return wait(row, held);
    if (run.revisionStarting) return wait(row, 'starting');
    if (run.notDispatched) return wait(row, run.result?.code === 'busy' ? 'busy' : 'unavailable');
    if (run.unanswered) return finish(row, { status: 'result_unknown', error: RESULT_UNKNOWN, durationMs: run.durationMs });
    if (run.outcome === 'refused' && run.result?.code === 'SECRET_UNAVAILABLE') {
      return finish(row, { status: 'not_started', error: SECRET_UNAVAILABLE });
    }
    const completed = run.status === 'success';
    const end = { status: completed ? 'completed' : 'failed', statusCode: run.statusCode, result: run.result, logs: run.logs,
      durationMs: run.durationMs,
      error: completed ? null : run.error ?? { kind: 'platform', message: String(run.result?.error ?? 'The call failed.') },
      metadata: invocation.backend === 'native' ? { workerStatus: run.workerStatus, outcome: run.outcome ?? 'platform' } : {} };
    // The answer exists only here: a short database outage must not lose it.
    for (let attempt = 1; ; attempt++) {
      try { return await finish(row, end); } catch (error) {
        if (attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt * retryMs / 2));
      }
    }
  }

  // Claims are serialized across replicas. Calls of a workspace go in the order of their acceptance, a
  // workspace holds at most maxPerWorkspace of the slots, and each gets its turn before any gets another.
  const claim = slots => inTransaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fn-background-claim', 0))");
    const { rows } = await client.query(`WITH open AS (
        SELECT activation_id, workspace_id, function_id, accepted_at, sent_at, next_attempt_at, wait_reason,
          claimed_by IS NOT NULL AND claim_expires_at > clock_timestamp() AS held,
          accepted_at <= clock_timestamp() - make_interval(secs => $3) AS expired
        FROM function_background_calls WHERE closed_at IS NULL
      ), held AS (
        SELECT workspace_id, count(*) AS busy FROM open WHERE held GROUP BY workspace_id
      ), backing_off AS (
        SELECT * FROM open WHERE NOT held AND sent_at IS NULL AND next_attempt_at > clock_timestamp()
      ), ready AS (
        SELECT o.activation_id, o.accepted_at, o.expired, o.sent_at, COALESCE(h.busy, 0) AS busy,
          row_number() OVER (PARTITION BY o.workspace_id ORDER BY o.accepted_at, o.activation_id) AS turn
        FROM open o LEFT JOIN held h ON h.workspace_id=o.workspace_id
        WHERE NOT o.held AND (o.sent_at IS NOT NULL OR o.expired OR (
          (o.next_attempt_at IS NULL OR o.next_attempt_at <= clock_timestamp())
          -- An older call that waits for capacity holds back its workspace; one that waits for its
          -- version holds back its Function.
          AND NOT EXISTS (SELECT 1 FROM backing_off e WHERE e.workspace_id=o.workspace_id
            AND (e.accepted_at, e.activation_id) < (o.accepted_at, o.activation_id)
            AND (e.wait_reason='busy' OR e.function_id=o.function_id))))
      )
      SELECT activation_id, expired FROM ready
      -- Ending a call takes no worker, so it does not count against the workspace.
      WHERE sent_at IS NOT NULL OR expired OR turn + busy <= $2
      ORDER BY turn, accepted_at, activation_id LIMIT $1`,
    [slots, maxPerWorkspace, waitLimitMs / 1000]);
    if (!rows.length) return [];
    const claimed = (await client.query(`UPDATE function_background_calls SET claimed_by=$2,
        claim_expires_at=clock_timestamp() + make_interval(secs => $3)
      WHERE activation_id IN (SELECT activation_id FROM function_background_calls
        WHERE activation_id=ANY($1::text[]) AND closed_at IS NULL
          AND (claimed_by IS NULL OR claim_expires_at <= clock_timestamp()) FOR UPDATE SKIP LOCKED)
      RETURNING *`, [rows.map(row => row.activation_id), owner, leaseMs / 1000])).rows;
    const byId = new Map(claimed.map(row => [row.activation_id, row]));
    return rows.filter(row => byId.has(row.activation_id)).map(row => ({ ...byId.get(row.activation_id), expired: row.expired }));
  });

  async function runOnce() {
    const slots = maxInFlight - running.size;
    if (stopped || slots <= 0) return;
    for (const row of await claim(slots)) {
      const work = execute(row)
        // The claim then runs out: an unsent call is taken up again, a sent one ends as "result unknown".
        .catch(error => log('background call will be taken up again', row.activation_id, error?.code ?? error?.message))
        .finally(() => { running.delete(row.activation_id); if (timer) void tick(); });
      running.set(row.activation_id, work);
    }
  }

  async function tick() {
    if (ticking) { again = true; return ticking; }
    ticking = (async () => {
      do {
        again = false;
        try { await runOnce(); } catch (error) { log('background call tick failed', error?.code ?? error?.message); }
      } while (again);
    })().finally(() => { ticking = null; });
    return ticking;
  }

  const renew = () => running.size && pool.query(`UPDATE function_background_calls
    SET claim_expires_at=clock_timestamp() + make_interval(secs => $3)
    WHERE activation_id=ANY($1::text[]) AND claimed_by=$2`, [[...running.keys()], owner, leaseMs / 1000])
    .catch(error => log('background claims could not be renewed', error?.code ?? error?.message));

  return {
    tick,
    kick() { if (timer) void tick(); },
    // One pass, resolved when the calls it claimed have been dealt with.
    async drain() { await tick(); await Promise.all(running.values()); },
    start(intervalMs = 1000) {
      stopped = false;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      heartbeat = setInterval(() => void renew(), Math.max(100, Math.floor(leaseMs / 3)));
      heartbeat.unref?.();
      void tick();
    },
    // Claims nothing more and gives the calls in flight graceMs to be recorded.
    async stop(graceMs = 0) {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await ticking;
      let grace;
      await Promise.race([Promise.all(running.values()), new Promise(resolve => { grace = setTimeout(resolve, graceMs); })]);
      clearTimeout(grace);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
    },
  };
}

let active = null;
export const setActiveBackgroundRunner = runner => { active = runner; };
export const activeBackgroundRunner = () => active;
