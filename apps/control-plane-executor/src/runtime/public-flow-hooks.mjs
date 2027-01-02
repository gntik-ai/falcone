import { ensureTriggerLastRunSchema, recordTriggerLastRun } from './flow-trigger-last-run.mjs';
import { recordFlowStartRejected } from './metrics-registry.mjs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import Ajv from 'ajv';
import { resolveTriggerSecretKey } from './flow-trigger-registry.mjs';
import { encryptFlowTriggerSecret, decryptFlowTriggerSecret } from './flow-trigger-secret-crypto.mjs';
import { clientError } from './errors.mjs';

const ajv = new Ajv({ strict: false });
export const MAX_HOOK_BYTES = 256 * 1024;
const invalid = () => clientError('Webhook authentication failed', 401, 'INVALID_SIGNATURE');
const badInput = () => clientError('Invalid webhook input', 400, 'INVALID_INPUT');
const secretKey = resolveTriggerSecretKey;
const HOOK_PENDING_RETENTION_MS = 24 * 60 * 60 * 1000;
export const HOOK_REPLAY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function assertHookSecretKey(triggers, key = secretKey()) {
  if (triggers?.some(trigger => trigger.kind === 'webhook') && !key) {
    throw clientError('FLOW_TRIGGER_SECRET_KEY is not configured', 503, 'TRIGGER_SECRET_KEY_UNCONFIGURED');
  }
}

export async function ensurePublicHookSchema(pool) {
  await ensureTriggerLastRunSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-public-hooks',0))");
    await createPublicHookTables(client);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function createPublicHookTables(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS flow_public_hooks (
    hook_id text PRIMARY KEY, tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL,
    trigger_id text NOT NULL, version integer NOT NULL, paused boolean NOT NULL DEFAULT false,
    cipher text NOT NULL, iv text NOT NULL, previous_secret jsonb, previous_until timestamptz,
    last_delivery text, last_result text, last_execution_id text, last_received_at timestamptz,
    UNIQUE (tenant_id,workspace_id,flow_id,trigger_id),
    FOREIGN KEY (tenant_id,workspace_id,flow_id) REFERENCES flow_definitions (tenant_id,workspace_id,flow_id) ON DELETE CASCADE
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS flow_hook_deliveries (
    hook_id text NOT NULL REFERENCES flow_public_hooks ON DELETE CASCADE, delivery_id text NOT NULL,
    prepared jsonb NOT NULL, execution_id text NOT NULL, receipt jsonb, accepted boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (hook_id,delivery_id)
  )`);
  await pool.query(`ALTER TABLE flow_hook_deliveries ADD COLUMN IF NOT EXISTS prepared_at timestamptz`);
  await pool.query(`UPDATE flow_hook_deliveries SET prepared_at=created_at WHERE prepared_at IS NULL`);
  await pool.query(`ALTER TABLE flow_hook_deliveries ALTER COLUMN prepared_at SET DEFAULT now(), ALTER COLUMN prepared_at SET NOT NULL`);
  await pool.query(`UPDATE flow_hook_deliveries SET prepared='{}'::jsonb WHERE accepted AND prepared<>'{}'::jsonb`);
  await pool.query(`CREATE INDEX IF NOT EXISTS flow_hook_deliveries_window ON flow_hook_deliveries(hook_id,created_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS flow_hook_deliveries_pending_retention ON flow_hook_deliveries(prepared_at) WHERE NOT accepted`);
  await pool.query(`CREATE INDEX IF NOT EXISTS flow_hook_deliveries_retention ON flow_hook_deliveries(created_at) WHERE accepted`);
  await pool.query(`CREATE TABLE IF NOT EXISTS flow_hook_refusals (
    address_hash text PRIMARY KEY, window_start timestamptz NOT NULL, attempts integer NOT NULL
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS flow_hook_digests (
    hook_id text NOT NULL, digest text NOT NULL, delivery_id text NOT NULL,
    tenant_id text NOT NULL, workspace_id text NOT NULL, valid_until timestamptz NOT NULL,
    PRIMARY KEY (hook_id,digest),
    FOREIGN KEY (hook_id,delivery_id) REFERENCES flow_hook_deliveries ON DELETE CASCADE
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS flow_hook_digests_delivery ON flow_hook_digests(hook_id,delivery_id)`);
  for (const table of ['flow_hook_digests', 'flow_public_hooks', 'flow_hook_deliveries', 'flow_hook_refusals']) {
    await pool.query(`REVOKE ALL ON ${table} FROM PUBLIC`);
    await pool.query(`DO $$ DECLARE data_role text; BEGIN
      FOREACH data_role IN ARRAY ARRAY['falcone_service','falcone_anon'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname=data_role) THEN
          EXECUTE format('REVOKE ALL ON ${table} FROM %I',data_role);
        END IF;
      END LOOP;
    END $$`);
  }
}

// Called inside the publisher's existing flow/audit transaction. Unchanged triggers keep their address and secret.
export async function syncPublicHooks(client, identity, version, triggers = [], key = secretKey(), { reuseSecrets = false } = {}) {
  assertHookSecretKey(triggers, key);
  const values = [identity.tenantId, identity.workspaceId, identity.flowId];
  const ids = [], disclosed = [];
  for (const trigger of triggers.filter(trigger => trigger.kind === 'webhook')) {
    const id = `${identity.flowId}:webhook:${trigger.path ?? 'default'}`;
    ids.push(id);
    const secret = randomBytes(32).toString('base64url');
    const legacy = reuseSecrets ? (await client.query(`SELECT cipher,iv FROM flow_trigger_secrets WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4 AND status='active'`, [...values, id])).rows[0] : null;
    const encrypted = legacy ?? encryptFlowTriggerSecret(secret, key);
    const inserted = await client.query(`INSERT INTO flow_public_hooks
      (hook_id,tenant_id,workspace_id,flow_id,trigger_id,version,cipher,iv)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,workspace_id,flow_id,trigger_id) DO NOTHING RETURNING hook_id`,
    [randomBytes(32).toString('base64url'), ...values, id, version, encrypted.cipher, encrypted.iv]);
    if (inserted.rows[0] && !reuseSecrets) disclosed.push({ triggerId: id, address: `/v1/flow-hooks/${inserted.rows[0].hook_id}`, secret });
    await client.query(`UPDATE flow_public_hooks SET version=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4`, [...values, id, version]);
  }
  await client.query(`DELETE FROM flow_public_hooks WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND NOT (trigger_id=ANY($4::text[]))`, [...values, ids]);
  return disclosed;
}


// Backfill addresses for versions published before this runtime was deployed. Existing encrypted
// Temporal secrets can be reused; owners of native hooks obtain a fresh secret through rotation.
export async function reconcilePublicHooks(pool) {
  const candidates = (await pool.query(`SELECT d.tenant_id,d.workspace_id,d.flow_id FROM flow_definitions d
    JOIN flow_versions v ON v.tenant_id=d.tenant_id AND v.workspace_id=d.workspace_id AND v.flow_id=d.flow_id AND v.version=d.published_version
    WHERE v.definition_json->'triggers' @> '[{"kind":"webhook"}]'::jsonb`)).rows;
  for (const candidate of candidates) {
    const client = await pool.connect();
    const values = [candidate.tenant_id, candidate.workspace_id, candidate.flow_id];
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", values.slice(0, 2));
      const flow = (await client.query('SELECT published_version FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 FOR UPDATE', values)).rows[0];
      if (flow) {
        const version = (await client.query('SELECT definition_json FROM flow_versions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND version=$4', [...values, flow.published_version])).rows[0];
        if (version) await syncPublicHooks(client, { tenantId: values[0], workspaceId: values[1], flowId: values[2] }, flow.published_version, version.definition_json.triggers, secretKey(), { reuseSecrets: true });
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
}

function containsNul(value) {
  if (typeof value === 'string') return value.includes('\0');
  if (value && typeof value === 'object') return Object.entries(value).some(([key, child]) => key.includes('\0') || containsNul(child));
  return false;
}

function validateInput(definition, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badInput();
  const descriptors = definition.inputs ?? {};
  const schema = { type: 'object', properties: Object.fromEntries(Object.entries(descriptors).map(([name, value]) => [name, { type: value.type }])),
    required: Object.entries(descriptors).filter(([, value]) => value.required).map(([name]) => name), additionalProperties: false };
  // Ajv caches by schema identity; release each transient schema even on invalid input.
  try { if (!ajv.validate(schema, input)) throw badInput(); }
  finally { ajv.removeSchema(schema); }
}

export function createPublicFlowHooks({ pool, prepare, send, accept, now = Date.now, masterKey = secretKey }) {
  const getKey = () => typeof masterKey === 'function' ? masterKey() : masterKey;
  async function refuse(addressKey, error = invalid()) {
    const timestamp = new Date(now());
    await pool.query(`DELETE FROM flow_hook_refusals WHERE window_start < $1 AND address_hash IN (SELECT address_hash FROM flow_hook_refusals WHERE window_start < $1 LIMIT 1000)`, [new Date(now() - 60000)]);
    const result = await pool.query(`INSERT INTO flow_hook_refusals VALUES ($1,$2,1)
      ON CONFLICT (address_hash) DO UPDATE SET
        attempts=CASE WHEN flow_hook_refusals.window_start <= $2 - interval '1 minute' THEN 1 ELSE flow_hook_refusals.attempts+1 END,
        window_start=CASE WHEN flow_hook_refusals.window_start <= $2 - interval '1 minute' THEN $2 ELSE flow_hook_refusals.window_start END RETURNING attempts,window_start`,
    [createHash('sha256').update(addressKey).digest('hex'), timestamp]);
    if (result.rows[0].attempts > 30) throw limited(+result.rows[0].window_start + 60000);
    throw error;
  }
  function limited(until) {
    return Object.assign(clientError('Webhook rate limit exceeded', 429, 'RATE_LIMITED'), { retryAfter: Math.max(1, Math.ceil((until - now()) / 1000)) });
  }
  function signed(row, headers, raw) {
    const timestamp = headers['x-falcone-timestamp'];
    const v2 = Object.hasOwn(headers, 'x-falcone-signature-v2');
    const deliveryId = headers['x-falcone-delivery'];
    const signature = headers[v2 ? 'x-falcone-signature-v2' : 'x-falcone-signature'];
    if (v2 && (typeof deliveryId !== 'string' || deliveryId.length < 1 || deliveryId.length > 128)) return false;
    if (typeof timestamp !== 'string' || !/^\d{1,13}$/.test(timestamp) || Math.abs(now() - Number(timestamp) * 1000) > 300000 || typeof signature !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signature) || !getKey()) return false;
    const previous = Array.isArray(row.previous_secret) ? row.previous_secret.filter(value => Date.parse(value.expiresAt) > now()) : [];
    const secrets = [{ cipher: row.cipher, iv: row.iv }, ...previous];
    let verified = false;
    for (const value of secrets) {
      try {
        const secret = decryptFlowTriggerSecret(value.cipher, value.iv, getKey());
        const expected = createHmac('sha256', secret).update(v2 ? `${timestamp}.${deliveryId}.` : `${timestamp}.`).update(raw).digest();
        verified = timingSafeEqual(expected, Buffer.from(signature, 'hex')) || verified;
      } catch { /* Missing or changed encryption keys fail closed. */ }
    }
    return verified;
  }
  // Only authenticated requests enter admission. Bound retained bodies and reserve at least
  // two of the four metadata connections for quota, credentials and management.
  let admitted = 0, active = 0;
  const busyHooks = new Set();
  const pause = () => new Promise(resolve => setTimeout(resolve, 25));
  async function acquire(hookId) {
    if (admitted >= 32) throw limited(now() + 1000);
    admitted++;
    const deadline = Date.now() + 30000;
    for (;;) {
      if (Date.now() >= deadline) { admitted--; throw limited(now() + 1000); }
      if (active >= 2 || busyHooks.has(hookId)) { await pause(); continue; }
      active++; busyHooks.add(hookId);
      let client;
      try {
        client = await pool.connect();
        const result = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`flow-hook:${hookId}`]);
        if (result.rows[0].locked) return client;
      } catch (error) {
        client?.release(); active--; busyHooks.delete(hookId); admitted--;
        throw error;
      }
      client.release(); active--; busyHooks.delete(hookId);
      await pause();
    }
  }
  async function deliver({ hookId, headers, rawBody, sourceAddress }) {
    let validatedDeliveryId = null, authenticated = false, recorded = false;
    const record = reason => {
      if (!recorded) { recordFlowStartRejected('webhook', reason); recorded = true; }
    };
    const refuseRequest = async (error = invalid()) => {
      if (authenticated) record(error.statusCode === 400 ? 'invalid_input' : 'quota');
      let rejection = error;
      try { await refuse(sourceAddress ? `peer:${sourceAddress}` : `hook:${hookId}`, error); }
      catch (result) { rejection = result; }
      if (authenticated && rejection.statusCode < 500) await pool.query(`UPDATE flow_public_hooks SET last_delivery=$2,last_result=$3,last_execution_id=NULL,last_received_at=$4 WHERE hook_id=$1`,
        [hookId, validatedDeliveryId, rejection.statusCode === 429 ? 'rate_limited' : rejection.statusCode === 400 ? 'invalid_input' : 'authentication_failed', new Date(now())]);
      throw rejection;
    };
    if (rawBody.length > MAX_HOOK_BYTES) return refuseRequest(badInput());
    const row = (await pool.query(`SELECT h.*,v.definition_json,d.created_by FROM flow_public_hooks h
      JOIN flow_definitions d USING (tenant_id,workspace_id,flow_id)
      JOIN flow_versions v ON v.tenant_id=h.tenant_id AND v.workspace_id=h.workspace_id AND v.flow_id=h.flow_id AND v.version=h.version
      WHERE h.hook_id=$1 AND d.published_version=h.version`, [hookId])).rows[0];
    if (!row) return refuseRequest();
    if (!signed(row, headers, rawBody)) return refuseRequest();
    authenticated = true;
    if (row.paused) { record('paused'); return refuseRequest(); }
    const suppliedId = headers['x-falcone-delivery'];
    if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] ?? '') ||
      (suppliedId !== undefined && (typeof suppliedId !== 'string' || suppliedId.length < 1 || suppliedId.length > 128))) return refuseRequest(badInput());
    const deliveryId = suppliedId ?? createHash('sha256').update(headers['x-falcone-timestamp']).update('.').update(rawBody).digest('hex');
    const digest = createHash('sha256').update(JSON.stringify([hookId, headers['x-falcone-timestamp']])).update(rawBody).digest('hex');
    const v2 = Object.hasOwn(headers, 'x-falcone-signature-v2');
    validatedDeliveryId = deliveryId;
    let input;
    try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)); if (!input || typeof input !== 'object' || Array.isArray(input) || containsNul(input)) throw badInput(); }
    catch { return refuseRequest(badInput()); }
    let client;
    try { client = await acquire(hookId); }
    catch (error) { if (error.statusCode === 429) record('quota'); throw error; }
    // Session lock spans persistence and the engine call. A disconnected pod releases it automatically;
    // its successor sends the durable request with the same engine idempotency key.
    const lock = `flow-hook:${hookId}`;
    try {
      await client.query(`DELETE FROM flow_hook_deliveries WHERE hook_id=$1 AND ((accepted AND created_at<$2 AND NOT EXISTS (SELECT 1 FROM flow_hook_digests g WHERE g.hook_id=flow_hook_deliveries.hook_id AND g.delivery_id=flow_hook_deliveries.delivery_id AND g.valid_until >= $4)) OR (NOT accepted AND prepared_at<=$3))`, [hookId, new Date(now() - HOOK_REPLAY_RETENTION_MS), new Date(now() - HOOK_PENDING_RETENTION_MS), new Date(now())]);
      const current = (await client.query(`SELECT h.*,v.definition_json,d.created_by FROM flow_public_hooks h
        JOIN flow_definitions d USING (tenant_id,workspace_id,flow_id)
        JOIN flow_versions v ON v.tenant_id=h.tenant_id AND v.workspace_id=h.workspace_id AND v.flow_id=h.flow_id AND v.version=h.version
        WHERE h.hook_id=$1 AND d.published_version=h.version`, [hookId])).rows[0];
      if (!current || !signed(current, headers, rawBody)) { authenticated = false; return await refuseRequest(); }
      if (current.paused) { record('paused'); return await refuseRequest(); }
      // The hook lock covers the digest as well as the supplied id, across pods.
      // Pending mappings recover the same durable engine request after an interrupted start.
      const replay = !v2 && (await client.query('SELECT delivery_id FROM flow_hook_digests WHERE hook_id=$1 AND digest=$2', [hookId, digest])).rows[0];
      const effectiveId = replay ? replay.delivery_id : deliveryId;
      let delivery = (await client.query('SELECT * FROM flow_hook_deliveries WHERE hook_id=$1 AND delivery_id=$2', [hookId, effectiveId])).rows[0];
      if (!delivery) {
        try { validateInput(current.definition_json, input); } catch { return await refuseRequest(badInput()); }
        const window = (await client.query(`SELECT count(*)::int AS count,min(created_at) AS first FROM flow_hook_deliveries WHERE hook_id=$1 AND created_at>$2`, [hookId, new Date(now() - 60000)])).rows[0];
        if (window.count >= 60) { record('quota'); throw limited(+window.first + 60000); }
        const identity = { tenantId: current.tenant_id, workspaceId: current.workspace_id, actorId: current.created_by, roleName: 'service' };
        const prepared = await prepare({ identity, startedActor: current.trigger_id, flowId: row.flow_id, version: current.version, input, triggerType: 'webhook' });
        prepared.body.idempotencyKey = createHash('sha256').update(JSON.stringify([hookId, deliveryId])).digest('hex');
        // Persist the recovery request and its digest together, including on connection loss.
        delivery = (await client.query(`WITH delivery AS (
          INSERT INTO flow_hook_deliveries (hook_id,delivery_id,prepared,execution_id,created_at,prepared_at)
          VALUES ($1,$2,$3,$4,$5,$5) RETURNING *
        ), digest AS (
          INSERT INTO flow_hook_digests (hook_id,digest,delivery_id,tenant_id,workspace_id,valid_until)
          SELECT hook_id,$6,delivery_id,$7,$8,$9 FROM delivery ON CONFLICT DO NOTHING
        ) SELECT * FROM delivery`,
        [hookId, deliveryId, prepared, prepared.workflowId, new Date(now()), digest, current.tenant_id, current.workspace_id, new Date(Number(headers['x-falcone-timestamp']) * 1000 + 300000)])).rows[0];
      } else {
        await client.query(`INSERT INTO flow_hook_digests (hook_id,digest,delivery_id,tenant_id,workspace_id,valid_until) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [hookId, digest, delivery.delivery_id, current.tenant_id, current.workspace_id, new Date(Number(headers['x-falcone-timestamp']) * 1000 + 300000)]);
      }
      if (!delivery.accepted) {
        if (!delivery.receipt && +delivery.created_at <= now() - 60000) {
          const window = (await client.query(`SELECT count(*)::int AS count,min(created_at) AS first FROM flow_hook_deliveries WHERE hook_id=$1 AND created_at>$2`, [hookId, new Date(now() - 60000)])).rows[0];
          if (window.count >= 60) { record('quota'); throw limited(+window.first + 60000); }
          await client.query('UPDATE flow_hook_deliveries SET created_at=$3 WHERE hook_id=$1 AND delivery_id=$2', [hookId, effectiveId, new Date(now())]);
        }
        let receipt = delivery.receipt;
        if (!receipt) {
          try { receipt = await send(delivery.prepared); }
          catch (error) {
            // Explicit engine refusals cannot have started a run; discard their input immediately.
            if (['INVALID_WORKFLOW_REQUEST', 'INVALID_INPUT', 'WORKFLOW_START_FORBIDDEN', 'WORKFLOW_START_REJECTED', 'START_EXPIRED'].includes(error.code)) {
              await client.query('DELETE FROM flow_hook_deliveries WHERE hook_id=$1 AND delivery_id=$2', [hookId, effectiveId]);
            }
            throw error;
          }
        }
        await client.query('UPDATE flow_hook_deliveries SET receipt=$3 WHERE hook_id=$1 AND delivery_id=$2', [hookId, effectiveId, receipt]);
        try { await accept(delivery.prepared, receipt); }
        finally { await client.query('UPDATE flow_hook_deliveries SET receipt=$3 WHERE hook_id=$1 AND delivery_id=$2', [hookId, effectiveId, receipt]); }
        if (receipt.startedAt) await recordTriggerLastRun(client, { tenantId: row.tenant_id, workspaceId: row.workspace_id, flowId: row.flow_id, triggerId: row.trigger_id, executionId: delivery.execution_id, startedAt: receipt.startedAt });
      }
      // An accepted v2 delivery supersedes a pending digest reservation, but never
      // another accepted delivery. Publish acceptance and this mapping atomically.
      await client.query(`WITH accepted_delivery AS (
        UPDATE flow_hook_deliveries SET accepted=true,prepared='{}'::jsonb WHERE hook_id=$1 AND delivery_id=$2
      ) UPDATE flow_hook_digests g SET delivery_id=$2 WHERE g.hook_id=$1 AND g.digest=$3
        AND NOT EXISTS (SELECT 1 FROM flow_hook_deliveries d
          WHERE d.hook_id=g.hook_id AND d.delivery_id=g.delivery_id AND d.accepted)`, [hookId, effectiveId, digest]);
      await client.query(`UPDATE flow_public_hooks SET last_delivery=$2,last_result='started',last_execution_id=$3,last_received_at=$4 WHERE hook_id=$1`, [hookId, deliveryId, delivery.execution_id, new Date(now())]);
      return { executionId: delivery.execution_id };
    } catch (error) {
      if (error.statusCode === 429) error.retryAfter ??= 60;
      await client.query('UPDATE flow_public_hooks SET last_delivery=$2,last_result=$3,last_execution_id=NULL,last_received_at=$4 WHERE hook_id=$1',
        [hookId, deliveryId, error.statusCode === 429 ? 'rate_limited' : error.statusCode === 400 ? 'invalid_input' : error.statusCode === 401 ? 'authentication_failed' : 'start_failed', new Date(now())]).catch(() => {});
      throw error;
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lock]).catch(() => {});
      client.release();
      active--; admitted--; busyHooks.delete(hookId);
    }
  }
  async function manage({ identity, flowId, hookId, action = 'get' }) {
    const values = [hookId, identity.tenantId, identity.workspaceId, flowId];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query(`SELECT * FROM flow_public_hooks WHERE hook_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND flow_id=$4 FOR UPDATE`, values)).rows[0];
      if (!row) throw clientError('Webhook not found', 404, 'HOOK_NOT_FOUND');
      let secret;
      if (action === 'pause' || action === 'resume') await client.query('UPDATE flow_public_hooks SET paused=$2 WHERE hook_id=$1', [hookId, action === 'pause']);
      else if (action === 'rotate') {
        assertHookSecretKey([{ kind: 'webhook' }], getKey());
        secret = randomBytes(32).toString('base64url');
        const encrypted = encryptFlowTriggerSecret(secret, getKey());
        await client.query(`UPDATE flow_public_hooks SET previous_secret=$2,previous_until=$3,cipher=$4,iv=$5 WHERE hook_id=$1`,
        [hookId, JSON.stringify([...(Array.isArray(row.previous_secret) ? row.previous_secret.filter(value => Date.parse(value.expiresAt) > now()) : []),
          { cipher: row.cipher, iv: row.iv, expiresAt: new Date(now() + 600000).toISOString() }]), new Date(now() + 600000), encrypted.cipher, encrypted.iv]);
      }
      const last = (await client.query('SELECT execution_id,started_at FROM flow_trigger_last_runs WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4', [identity.tenantId, identity.workspaceId, flowId, row.trigger_id])).rows[0];
      await client.query('COMMIT');
      return { lastExecutionId: last?.execution_id ?? row.last_execution_id ?? null, lastStartedAt: last?.started_at?.toISOString() ?? null, hookId, triggerId: row.trigger_id, address: `/v1/flow-hooks/${hookId}`, paused: action === 'pause' ? true : action === 'resume' ? false : row.paused,
        lastDelivery: row.last_delivery, lastResult: row.last_result, lastReceivedAt: row.last_received_at, ...(secret ? { secret } : {}) };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async function list({ identity, flowId }) {
    const rows = (await pool.query('SELECT hook_id FROM flow_public_hooks WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [identity.tenantId, identity.workspaceId, flowId])).rows;
    return { items: await Promise.all(rows.map(row => manage({ identity, flowId, hookId: row.hook_id }))) };
  }
  async function prune() {
    // A fresh retry near the retention boundary must remain protected until its timestamp expires.
    // Recovery must not outlive the prepared execution credential; retries never extend this deadline.
    await pool.query(`DELETE FROM flow_hook_deliveries WHERE (accepted AND created_at<$1 AND NOT EXISTS (SELECT 1 FROM flow_hook_digests g WHERE g.hook_id=flow_hook_deliveries.hook_id AND g.delivery_id=flow_hook_deliveries.delivery_id AND g.valid_until >= $3)) OR (NOT accepted AND prepared_at<=$2)`, [new Date(now() - HOOK_REPLAY_RETENTION_MS), new Date(now() - HOOK_PENDING_RETENTION_MS), new Date(now())]);
  }
  return { deliver, manage, list, prune };
}
