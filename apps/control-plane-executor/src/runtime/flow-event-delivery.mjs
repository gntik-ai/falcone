import { ensureTriggerLastRunSchema, recordTriggerLastRun } from './flow-trigger-last-run.mjs';
import { recordFlowStartRejected, flowStartRejectionReason } from './metrics-registry.mjs';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { clientError } from './errors.mjs';

export const FLOW_CHAIN_HEADER = 'x-falcone-flow-chain-length';

function isStorableEventInput(input) {
  const pending = [input];
  while (pending.length) {
    const value = pending.pop();
    // Unicode mode matches lone surrogates while allowing valid surrogate pairs.
    if (typeof value === 'string' && /[\u0000\uD800-\uDFFF]/u.test(value)) return false;
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) pending.push(key, child);
    }
  }
  return true;
}
// Workspace topic identity prevents offset reuse after deletion and recreation.
// Legacy registrations retain an empty delivery identity until their topic changes.
export const eventDeliveryKey = (reg, topic, partition, offset) => `pe:${createHash('sha256').update(JSON.stringify([reg.tenant_id, reg.workspace_id, reg.trigger_id, topic, partition, offset, ...(reg.delivery_identity ? [reg.delivery_identity] : [])])).digest('hex')}`;

export function validateEventTrigger(trigger) {
  const topic = trigger.topic ?? trigger.eventType;
  if (typeof topic !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/.test(topic) || topic.startsWith('evt.') || topic.startsWith('falcone.') || ['pg-changes', 'mongo-changes'].includes(topic)) {
    throw clientError('A platform-event trigger must name a workspace topic', 422, 'INVALID_EVENT_TOPIC');
  }
  const filter = trigger.filter;
  if (filter !== undefined && (!filter || Array.isArray(filter) || typeof filter !== 'object' || Object.keys(filter).length > 5)) {
    throw clientError('Event filters support at most five top-level fields', 422, 'INVALID_EVENT_FILTER');
  }
  return topic;
}

export async function ensureFlowEventChainSchema(pool) {
  await pool.query(`DO $$ BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-event-chains',0));
    CREATE TABLE IF NOT EXISTS flow_event_run_chains (
      tenant_id text NOT NULL, workspace_id text NOT NULL, run_id text NOT NULL,
      chain_length integer NOT NULL CHECK (chain_length BETWEEN 1 AND 5), PRIMARY KEY (tenant_id, workspace_id, run_id));
    ALTER TABLE flow_event_run_chains ENABLE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='flow_event_run_chains' AND policyname='flow_event_scope') THEN
      CREATE POLICY flow_event_scope ON flow_event_run_chains USING
        (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true))
        WITH CHECK (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true));
    END IF;
    REVOKE ALL ON flow_event_run_chains FROM PUBLIC;
  END $$`);
}

// A session lock serializes each trigger across pods. Every checkpoint is committed before the
// next network operation; a crashed process releases its lock without rolling back checkpoints.
export function createEventDeliveryStore(pool) {
  const memory = new Map(), locks = new Map();
  let lockPool;
  let cleanupAt = 0;
  async function ensureSchema() {
    if (!pool) return;
    await pool.query(`CREATE TABLE IF NOT EXISTS flow_event_deliveries (
      delivery_key text PRIMARY KEY, trigger_scope text NOT NULL, tenant_id text NOT NULL, workspace_id text NOT NULL, state jsonb NOT NULL,
      admitted_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now())`);
    await pool.query('CREATE INDEX IF NOT EXISTS flow_event_deliveries_rate_idx ON flow_event_deliveries (trigger_scope, admitted_at)');
    await pool.query("CREATE INDEX IF NOT EXISTS flow_event_deliveries_retention_idx ON flow_event_deliveries (((state->>'acknowledgedAt')::bigint)) WHERE state ? 'result' AND state ? 'acknowledgedAt'");
    await pool.query('ALTER TABLE flow_event_deliveries ENABLE ROW LEVEL SECURITY');
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='flow_event_deliveries' AND policyname='flow_event_scope') THEN
        CREATE POLICY flow_event_scope ON flow_event_deliveries USING
          (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true))
          WITH CHECK (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true));
      END IF;
    END $$`);
    await pool.query('REVOKE ALL ON flow_event_deliveries FROM PUBLIC');
    await ensureFlowEventChainSchema(pool);
    await ensureTriggerLastRunSchema(pool);
  }
  async function withDelivery(scope, key, callback) {
    if (!pool) {
      const previous = locks.get(scope) ?? Promise.resolve();
      let unlock;
      const current = new Promise(resolve => { unlock = resolve; });
      locks.set(scope, current);
      await previous;
      try {
        return await callback(memory.get(key)?.state, async (state, admittedAt) => {
          memory.set(key, { state: structuredClone(state), scope, admittedAt: admittedAt ?? memory.get(key)?.admittedAt });
        }, async since => [...memory.values()].filter(row => row.scope === scope && row.admittedAt > since).length);
      } finally { unlock(); if (locks.get(scope) === current) locks.delete(scope); }
    }
    // Lock connections are separate from admission/credential queries, including with a one-slot
    // metadata pool. Holding a trigger lock must never consume the last admission connection.
    const locking = pool.options ? (lockPool ??= new pg.Pool({ ...pool.options, password: pool.options.password, max: 2 })) : pool;
    const client = await locking.connect();
    let locked = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [scope])).rows[0].locked;
      if (!locked) return 1000;
      const row = (await client.query('SELECT state FROM flow_event_deliveries WHERE delivery_key=$1', [key])).rows[0];
      return await callback(row?.state, async (state, admittedAt) => {
        await client.query(`INSERT INTO flow_event_deliveries (delivery_key,trigger_scope,state,admitted_at,tenant_id,workspace_id) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (delivery_key) DO UPDATE SET state=EXCLUDED.state, admitted_at=COALESCE(EXCLUDED.admitted_at,flow_event_deliveries.admitted_at),updated_at=now()`,
        [key, scope, state, admittedAt == null ? null : new Date(admittedAt), ...JSON.parse(scope).slice(0, 2)]);
      }, async since => Number((await client.query('SELECT count(*) FROM flow_event_deliveries WHERE trigger_scope=$1 AND admitted_at>$2', [scope, new Date(since)])).rows[0].count));
    } finally {
      try { if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [scope]); }
      catch { client.release(true); locked = null; }
      if (locked !== null) client.release();
    }
  }
  async function recordChain(reg, receipt, length) {
    if (pool && receipt?.runId) await pool.query(`INSERT INTO flow_event_run_chains (tenant_id,workspace_id,run_id,chain_length) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [reg.tenant_id, reg.workspace_id, receipt.runId, length]);
  }
  async function acknowledge(keys, timestamp) {
    if (!keys.length) return;
    if (pool) await pool.query("UPDATE flow_event_deliveries SET state=jsonb_set(state,'{acknowledgedAt}',to_jsonb($2::bigint)) WHERE delivery_key=ANY($1::text[]) AND state ? 'result'", [keys, timestamp]);
    else for (const key of keys) { const row = memory.get(key); if (row?.state.result) row.state.acknowledgedAt = timestamp; }
  }
  async function cleanup(timestamp = Date.now()) {
    if (timestamp < cleanupAt) return;
    // Only settled offsets acknowledged by Kafka can expire. Uncommitted retries survive
    // indefinitely; a crash between commit and acknowledgement merely retains an extra row.
    const cutoff = timestamp - 30 * 86400000;
    if (pool) {
      // Drain the fixed cutoff in bounded batches; a fixed hourly row limit would
      // fall behind even a single trigger running at sixty starts per minute.
      let batch;
      do {
        batch = await pool.query(`UPDATE flow_event_deliveries SET state=state-'prepared' WHERE ctid IN (
          SELECT ctid FROM flow_event_deliveries WHERE state ? 'result' AND state ? 'prepared' LIMIT 1000)`);
      } while (batch.rowCount === 1000);
      do {
        batch = await pool.query(`DELETE FROM flow_event_deliveries WHERE ctid IN (
          SELECT ctid FROM flow_event_deliveries WHERE state ? 'result' AND state ? 'acknowledgedAt'
          AND (state->>'acknowledgedAt')::bigint < $1 ORDER BY (state->>'acknowledgedAt')::bigint LIMIT 1000)`, [cutoff]);
      } while (batch.rowCount === 1000);
    } else for (const [key, row] of memory) if (row.state.result && row.state.acknowledgedAt < cutoff) memory.delete(key);
    cleanupAt = timestamp + 3600000;
  }
  return { ensureSchema, withDelivery, recordChain, acknowledge, cleanup,
    async recordLastRun(reg, executionId, startedAt) {
      if (pool) await recordTriggerLastRun(pool, { tenantId: reg.tenant_id, workspaceId: reg.workspace_id, flowId: reg.flow_id, triggerId: reg.trigger_id, executionId, startedAt });
    }, async close() { const current = lockPool; lockPool = undefined; await current?.end(); } };
}

export function createEventDeliveryHandler({ store, prepare, send, accept, start, now = Date.now, maxDeferMs = 600000, logger = console }) {
  return async function deliver(reg, { topic, partition, message }) {
    const key = eventDeliveryKey(reg, topic, partition, message.offset);
    const scope = JSON.stringify([reg.tenant_id, reg.workspace_id, reg.trigger_id]);
    return store.withDelivery(scope, key, async (existing, save, recentCount) => {
      const state = existing ?? { firstSeen: now(), attempts: 0 };
      if (state.result) return;
      if (state.retryAt > now()) return state.retryAt - now();
      const finish = async result => { delete state.prepared; state.result = result; await save(state);
        if (result !== 'started') recordFlowStartRejected('platform_event', flowStartRejectionReason(result));
        logger.info?.('[flow-event-trigger]', { key, result }); };
      if (!state.prepared && reg.start_offsets?.[partition] != null && BigInt(message.offset) < BigInt(reg.start_offsets[partition])) return;
      const headers = Object.fromEntries(Object.entries(message.headers ?? {}).map(([name, value]) => [name, Array.isArray(value) ? value.map(v => v.toString()) : value?.toString() ?? null]));
      const chainLength = Number(headers[FLOW_CHAIN_HEADER] ?? 0) + 1;
      if (!Number.isSafeInteger(chainLength) || chainLength < 1 || chainLength > 5) return finish('FLOW_CHAIN_LIMIT');
      if ((message.value?.length ?? 0) > 256 * 1024) return finish('EVENT_TOO_LARGE');
      // Once a send may have reached the engine, replay it even if the flow was paused.
      if (state.admittedAt == null && !state.receipt && (reg.paused || (message.timestamp != null && (reg.resume_after || !reg.start_offsets) && Number(message.timestamp) < +new Date(reg.resume_after ?? reg.created_at)))) return finish('skipped');
      let value = message.value?.toString() ?? null;
      try { value = JSON.parse(value); } catch { /* Non-JSON messages remain text. */ }
      const input = { event: { topic, key: message.key?.toString() ?? null, headers, value, timestamp: message.timestamp ?? null } };
      if (!isStorableEventInput(input)) return finish('INVALID_EVENT_INPUT');
      if (Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) return finish('EVENT_TOO_LARGE');
      if (reg.trigger_def?.filter && !Object.entries(reg.trigger_def.filter).every(([field, expected]) => value && typeof value === 'object' && Object.hasOwn(value, field) && isDeepStrictEqual(value[field], expected))) return finish('filtered');
      if (!state.receipt && (!state.admittedAt || state.admittedAt <= now() - 60000) && await recentCount(now() - 60000) >= 60) return 1000;
      if (!existing) await save(state);
      try {
        if (!state.prepared) {
          const args = { identity: { tenantId: reg.tenant_id, workspaceId: reg.workspace_id, actorId: 'flow-event-trigger', roleName: 'service' },
            startedActor: reg.trigger_id, flowId: reg.flow_id, version: reg.version, triggerType: 'platform_event', workflowIdOverride: key,
            input };
          state.prepared = prepare ? await prepare(args) : args;
          if (state.prepared.body) {
            state.prepared.body.idempotencyKey = key;
            state.prepared.body.startBefore = new Date(state.firstSeen + maxDeferMs).toISOString();
          }
          await save(state);
        }
        if (!state.receipt) {
          state.admittedAt = now();
          await save(state, state.admittedAt);
          state.receipt = (send ? await send(state.prepared) : await start(state.prepared)) ?? {};
          await save(state);
        }
        await store.recordChain(reg, state.receipt, chainLength);
        if (accept) await accept(state.prepared, state.receipt);
        await save(state);
        if (state.receipt.startedAt) await store.recordLastRun?.(reg, state.receipt.executionId ?? state.prepared.workflowId ?? state.prepared.workflowIdOverride, state.receipt.startedAt);
        await finish('started');
      } catch (error) {
        // Once a receipt exists, only persistence remains: it must never become a refusal.
        if (!state.receipt && error.statusCode && error.statusCode < 500 && error.statusCode !== 429 && error.code !== 'QUOTA_EXCEEDED') return finish(error.code === 'START_EXPIRED' ? 'missed' : error.code ?? 'START_REFUSED');
        if (!state.receipt && now() - state.firstSeen >= maxDeferMs) return finish('missed');
        state.attempts++;
        const delay = Math.min(1000 * 2 ** Math.min(state.attempts - 1, 6), 60000, state.receipt ? 60000 : Math.max(1, state.firstSeen + maxDeferMs - now()));
        state.retryAt = now() + delay;
        await save(state);
        return delay;
      }
    });
  };
}
