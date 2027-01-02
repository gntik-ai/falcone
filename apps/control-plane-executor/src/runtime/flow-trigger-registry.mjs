import { recordFlowStartRejected, recordScheduledStartDelay, flowStartRejectionReason } from './metrics-registry.mjs';
// Flow trigger registry (change: add-flows-triggers).
//
// The SINGLE place that converts a published flow's trigger declarations into ACTIVE listeners and
// translates external stimuli (cron fire, inbound webhook, platform event) into a
// StartWorkflowExecution. It is injected into flow-executor.mjs alongside the Temporal client so
// Temporal Schedule + Kafka SDK usage stays in one boundary (design.md D1).
//
// Three trigger surfaces, ONE invariant: tenant context is injected by the platform, NEVER
// accepted from an external caller.
//
//   cron           -> Temporal Schedule, id `{tenantId}:{workspaceId}:{flowId}` (design.md D2).
//                     The tenant + workspace are structurally encoded in the id so no schedule can
//                     be addressed across tenant boundaries. Overlap policy + catch-up window are
//                     taken verbatim from the DSL trigger options.
//   webhook        -> per-trigger HMAC secret (generateSigningSecret + executor-local encryption), stored in
//                     flow_trigger_secrets keyed by (trigger_id, tenant_id, workspace_id). The
//                     webhook route loads + verifies it before any Temporal call (route handler in
//                     server.mjs). The secret is returned ONCE at publish.
//   platform-event -> a flow_trigger_registrations row keyed by the structural topic ref; a single
//                     Kafka consumer group subscribes to the union of registered physical topics
//                     and starts the bound flow on each match (design.md D5). Topic names embed
//                     tenantId/workspaceId, so cross-tenant fan-out is structurally impossible.
//
// Relation to packages/scheduling-engine: flows use Temporal Schedules NATIVELY. The
// scheduling-engine standalone job table (scheduled_jobs) is NEVER touched here — the two
// subsystems are disjoint and a cron expression never fires twice from both (spec requirement).
//
// Storage backend mirrors flow-executor.mjs: with a `pool` it is Postgres-backed (RLS under
// falcone_app); with no pool it is an in-memory Map fallback (no-DB black-box mode). Temporal is a
// lazy gateway and may be injected directly (tests) to bypass a real connection.

import { randomUUID, createHash } from 'node:crypto';
import { createEventDeliveryStore, createEventDeliveryHandler, validateEventTrigger, eventDeliveryKey } from './flow-event-delivery.mjs';
import { nextFlowCron, parseFlowCron, flowCatchupMs } from '../../../../packages/internal-contracts/src/flow-cron.mjs';
import {
  generateSigningSecret,
  verifyIncomingWebhook,
} from '../../../../packages/webhook-engine/src/webhook-signing.mjs';
import {
  encryptFlowTriggerSecret,
  decryptFlowTriggerSecret,
} from './flow-trigger-secret-crypto.mjs';
import { clientError } from './errors.mjs';

const WORKFLOW_TYPE = 'DslInterpreterWorkflow';

// Map the three DSL trigger kinds (flow-definition.json: cron | webhook | platform-event) to the
// internal trigger_type discriminator stored in flow_trigger_registrations (DB CHECK uses
// underscores; the search-attribute / audit value matches).
export const TRIGGER_TYPES = Object.freeze({
  CRON: 'cron',
  WEBHOOK: 'webhook',
  PLATFORM_EVENT: 'platform_event',
  MANUAL: 'manual',
});

// Default Temporal Schedule overlap policy + catch-up window when the DSL trigger omits them.
// `skip` is the safe default for idempotent scheduled flows (no overlapping runs).
const DEFAULT_OVERLAP = 'skip';
const DEFAULT_CATCHUP_WINDOW = '1m';

// The Temporal SDK's ScheduleOverlapPolicy is an UPPERCASE enum
// (SKIP | BUFFER_ONE | BUFFER_ALL | CANCEL_OTHER | TERMINATE_OTHER | ALLOW_ALL); the DSL trigger
// options use friendly lowercase names. Map them here so `client.schedule.create` does not reject
// the value (`ValueError: Invalid enum value`). Unknown values fall back to the safe SKIP default.
const OVERLAP_POLICY_MAP = Object.freeze({
  skip: 'SKIP',
  allow: 'ALLOW_ALL',
  allow_all: 'ALLOW_ALL',
  buffer: 'BUFFER_ONE',
  buffer_one: 'BUFFER_ONE',
  buffer_all: 'BUFFER_ALL',
  cancel_other: 'CANCEL_OTHER',
  terminate_other: 'TERMINATE_OTHER',
});

function mapOverlapPolicy(value) {
  if (typeof value !== 'string') return 'SKIP';
  const upper = value.toUpperCase();
  if (Object.values(OVERLAP_POLICY_MAP).includes(upper)) return upper; // already an SDK enum value
  return OVERLAP_POLICY_MAP[value.toLowerCase()] ?? 'SKIP';
}

// ---------------------------------------------------------------------------------------------
// Trigger-def normalisation. The DSL (flow-definition.json) exposes each trigger as
// `{ kind, schedule?, path?, eventType?, options? }`. A stable per-trigger id is derived so the
// schedule id / secret row / registration row are addressable across publishes. The id is
// `{flowId}:{kind}:{discriminator}` so re-publishing the SAME trigger reuses the SAME id (the
// version swap upserts in place rather than orphaning).
// ---------------------------------------------------------------------------------------------

export function triggerIdFor(flowId, trigger) {
  const kind = trigger?.kind;
  if (kind === 'cron') return `${flowId}:cron:${trigger.schedule ?? 'default'}`;
  if (kind === 'webhook') return `${flowId}:webhook:${trigger.path ?? 'default'}`;
  if (kind === 'platform-event') {
    const filter = trigger.filter ? `:${createHash('sha256').update(JSON.stringify(Object.entries(trigger.filter).sort(([a], [b]) => a.localeCompare(b)))).digest('hex').slice(0, 16)}` : '';
    return `${flowId}:platform-event:${trigger.topic ?? trigger.eventType ?? 'default'}${filter}`;
  }
  return `${flowId}:${kind ?? 'unknown'}`;
}

function normaliseTriggerType(kind) {
  if (kind === 'cron') return TRIGGER_TYPES.CRON;
  if (kind === 'webhook') return TRIGGER_TYPES.WEBHOOK;
  if (kind === 'platform-event') return TRIGGER_TYPES.PLATFORM_EVENT;
  return null;
}

// The Temporal Schedule id for a flow's cron trigger. Structural tenant isolation (design.md D2):
// tenant + workspace are the leading segments so a foreign prefix is unaddressable.
export function scheduleIdFor(tenantId, workspaceId, flowId) {
  return `${tenantId}:${workspaceId}:${flowId}`;
}

// The structural physical topic a platform-event trigger subscribes to. Reuses the exact naming
// the producers emit (events-executor::physicalTopic / CDC bridge deriveTopic) so the consumer
// only ever subscribes to the tenant's own topics — the SOLE cross-tenant isolation mechanism.
export function physicalTopicForTrigger(tenantId, workspaceId, trigger) {
  const eventType = trigger?.topic ?? trigger?.eventType ?? '';
  if (eventType === 'pg-changes') return `${tenantId}.${workspaceId}.pg-changes`;
  if (eventType === 'mongo-changes') return `${tenantId}.${workspaceId}.mongo-changes`;
  // Default: a workspace events topic (evt.{workspaceId}.{eventType}).
  return `evt.${workspaceId}.${eventType}`;
}

// ---------------------------------------------------------------------------------------------
// Secret + registration store. Postgres-backed with a pool; in-memory Map otherwise.
// Tenant + workspace are ALWAYS taken from the verified identity, never from a request body.
// ---------------------------------------------------------------------------------------------

export function createTriggerStore({ pool } = {}) {
  const store = pool ? createPostgresTriggerStore(pool) : createInMemoryTriggerStore();
  const deliveries = createEventDeliveryStore(pool);
  const ensure = store.ensureSchema;
  store.ensureSchema = async () => {
    if (!pool?.connect) { await ensure(); await deliveries.ensureSchema(); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-event-schema',0))");
      await createPostgresTriggerStore(client).ensureSchema();
      await createEventDeliveryStore(client).ensureSchema();
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  store.deliveries = deliveries;
  store.publicationOwnsEvents = Boolean(pool);
  return store;
}

function createInMemoryTriggerStore() {
  // secrets key: `${tenantId} ${workspaceId} ${triggerId}` -> { row }
  const secrets = new Map();
  // registrations key: same shape -> { row }
  const regs = new Map();
  const pauseStates = new Map();
  const key = (t, w, id) => `${t} ${w} ${id}`;

  return {
    async ensureSchema() { /* no-op */ },

    async upsertSecret({ tenantId, workspaceId, flowId, triggerId, cipher, iv }) {
      const k = key(tenantId, workspaceId, triggerId);
      const row = {
        id: secrets.get(k)?.id ?? randomUUID(),
        trigger_id: triggerId, flow_id: flowId, tenant_id: tenantId, workspace_id: workspaceId,
        cipher, iv, status: 'active', created_at: new Date().toISOString(),
      };
      secrets.set(k, row);
      return row;
    },

    async getSecret({ tenantId, workspaceId, triggerId }) {
      const row = secrets.get(key(tenantId, workspaceId, triggerId));
      // Cross-tenant lookup returns nothing: the composite key embeds the tenant, so a foreign
      // tenantId never matches a row stored under tenant A.
      return row && row.status === 'active' ? row : null;
    },

    async revokeSecretsForFlow({ tenantId, workspaceId, flowId }) {
      let revoked = 0;
      for (const row of secrets.values()) {
        if (row.tenant_id === tenantId && row.workspace_id === workspaceId && row.flow_id === flowId && row.status === 'active') {
          row.status = 'revoked';
          revoked += 1;
        }
      }
      return { revoked };
    },

    async upsertRegistration({ tenantId, workspaceId, flowId, version, triggerId, triggerType, triggerDef, topicRef, startOffsets, topicIdentity }) {
      const k = key(tenantId, workspaceId, triggerId);
      const siblings = [...regs.values()].filter(row => row.tenant_id === tenantId && row.workspace_id === workspaceId && row.flow_id === flowId);
      const row = {
        id: regs.get(k)?.id ?? randomUUID(),
        flow_id: flowId, version, trigger_id: triggerId, trigger_type: triggerType,
        trigger_def: triggerDef, topic_ref: topicRef ?? null, topic_identity: topicIdentity ?? null,
        delivery_identity: regs.get(k)?.topic_identity === (topicIdentity ?? null) ? regs.get(k)?.delivery_identity ?? null : topicIdentity ?? null,
        tenant_id: tenantId, workspace_id: workspaceId,
        created_at: regs.get(k)?.created_at ?? new Date().toISOString(),
        start_offsets: regs.get(k)?.topic_identity === (topicIdentity ?? null) ? regs.get(k)?.start_offsets ?? startOffsets ?? null : startOffsets ?? null,
        paused: pauseStates.get(key(tenantId, workspaceId, flowId)) ?? regs.get(k)?.paused ?? (siblings.length > 0 && siblings.every(row => row.paused)),
        resume_after: regs.get(k)?.topic_identity === (topicIdentity ?? null) ? regs.get(k)?.resume_after ?? null : null,
        updated_at: new Date().toISOString(),
      };
      regs.set(k, row);
      return row;
    },

    async deleteRegistrationsForFlow({ tenantId, workspaceId, flowId }) {
      pauseStates.delete(key(tenantId, workspaceId, flowId));
      let removed = 0;
      for (const [k, row] of regs.entries()) {
        if (row.tenant_id === tenantId && row.workspace_id === workspaceId && row.flow_id === flowId) {
          regs.delete(k);
          removed += 1;
        }
      }
      return { removed };
    },

    async findRegistrationsByTopic({ topicRef }) {
      // Structural topic scope: the topicRef ALREADY embeds tenantId/workspaceId, so matching by
      // topicRef alone cannot cross tenants. We additionally filter by trigger_type for clarity.
      const out = [];
      for (const row of regs.values()) {
        if (row.trigger_type === TRIGGER_TYPES.PLATFORM_EVENT && row.topic_ref === topicRef) out.push(row);
      }
      return out;
    },

    async listEventRegistrations({ tenantId, workspaceId, flowId } = {}) {
      return [...regs.values()].filter(row => row.trigger_type === TRIGGER_TYPES.PLATFORM_EVENT && (!tenantId || row.tenant_id === tenantId) && (!workspaceId || row.workspace_id === workspaceId) && (!flowId || row.flow_id === flowId));
    },
    async pauseEvents({ tenantId, workspaceId, flowId, paused, offsets }) {
      pauseStates.set(key(tenantId, workspaceId, flowId), paused);
      for (const row of regs.values()) if (row.tenant_id === tenantId && row.workspace_id === workspaceId && row.flow_id === flowId && row.paused !== paused) { row.paused = paused; if (!paused) { row.resume_after = offsets ? null : new Date().toISOString(); row.start_offsets = offsets?.[row.trigger_id] ?? row.start_offsets; } }
    },
    async removeObsoleteEvents({ tenantId, workspaceId, flowId, triggerIds }) {
      for (const [k, row] of regs) if (row.tenant_id === tenantId && row.workspace_id === workspaceId && row.flow_id === flowId && row.trigger_type === TRIGGER_TYPES.PLATFORM_EVENT && !triggerIds.includes(row.trigger_id)) regs.delete(k);
    },
    async listEventTopics() {
      const topics = new Set();
      for (const row of regs.values()) {
        if (row.trigger_type === TRIGGER_TYPES.PLATFORM_EVENT && row.topic_ref) topics.add(row.topic_ref);
      }
      return [...topics];
    },

    async deleteAllForTenant({ tenantId }) {
      for (const k of pauseStates.keys()) if (k.startsWith(`${tenantId} `)) pauseStates.delete(k);
      let removed = 0;
      for (const [k, row] of secrets.entries()) if (row.tenant_id === tenantId) { secrets.delete(k); removed += 1; }
      for (const [k, row] of regs.entries()) if (row.tenant_id === tenantId) { regs.delete(k); removed += 1; }
      return { removed };
    },
  };
}

function createPostgresTriggerStore(pool) {
  return {
    async ensureSchema() {
      // Authoritative schema + RLS live in the .sql migrations
      // (../falcone-charts/charts/in-falcone/bootstrap/migrations/20260612-005,-006). ensureSchema mirrors
      // flow-executor.mjs so a standalone metadata pool boots without the Helm migration job.
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_trigger_secrets (
        id text NOT NULL DEFAULT gen_random_uuid()::text,
        trigger_id text NOT NULL,
        flow_id text NOT NULL,
        tenant_id text NOT NULL,
        workspace_id text NOT NULL,
        cipher text NOT NULL,
        iv text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (id),
        UNIQUE (trigger_id, tenant_id, workspace_id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_trigger_registrations (
        id text NOT NULL DEFAULT gen_random_uuid()::text,
        flow_id text NOT NULL,
        version integer NOT NULL,
        trigger_id text NOT NULL,
        trigger_type text NOT NULL,
        trigger_def jsonb NOT NULL DEFAULT '{}'::jsonb,
        topic_ref text,
        tenant_id text NOT NULL,
        workspace_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (id),
        UNIQUE (trigger_id, tenant_id, workspace_id)
      )`);
      await pool.query('ALTER TABLE flow_trigger_registrations ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false');
      await pool.query('ALTER TABLE flow_trigger_registrations ADD COLUMN IF NOT EXISTS resume_after timestamptz');
      await pool.query('ALTER TABLE flow_trigger_registrations ADD COLUMN IF NOT EXISTS start_offsets jsonb');
      await pool.query('ALTER TABLE flow_trigger_registrations ADD COLUMN IF NOT EXISTS topic_identity text');
      await pool.query('ALTER TABLE flow_trigger_registrations ADD COLUMN IF NOT EXISTS delivery_identity text');
      // Adopt existing topics without changing legacy delivery keys or publication offsets.
      await pool.query(`DO $$ BEGIN
        IF to_regclass('workspace_topics') IS NOT NULL THEN
          UPDATE flow_trigger_registrations r SET topic_identity=t.id::text FROM workspace_topics t
            WHERE r.topic_identity IS NULL AND r.tenant_id=t.tenant_id AND r.workspace_id=t.workspace_id AND r.topic_ref=t.physical_topic_name;
        END IF;
      END $$`);
      await ensureFlowPauseSchema(pool);
      await pool.query(`INSERT INTO flow_trigger_pause_state SELECT tenant_id,workspace_id,flow_id,bool_and(paused) FROM flow_trigger_registrations GROUP BY tenant_id,workspace_id,flow_id ON CONFLICT DO NOTHING`);
    },

    async upsertSecret({ tenantId, workspaceId, flowId, triggerId, cipher, iv }) {
      const res = await pool.query(
        `INSERT INTO flow_trigger_secrets (trigger_id, flow_id, tenant_id, workspace_id, cipher, iv, status)
           VALUES ($1,$2,$3,$4,$5,$6,'active')
         ON CONFLICT (trigger_id, tenant_id, workspace_id)
           DO UPDATE SET cipher = EXCLUDED.cipher, iv = EXCLUDED.iv, status = 'active'
         RETURNING *`,
        [triggerId, flowId, tenantId, workspaceId, cipher, iv],
      );
      return res.rows[0];
    },

    async getSecret({ tenantId, workspaceId, triggerId }) {
      const res = await pool.query(
        `SELECT * FROM flow_trigger_secrets
           WHERE trigger_id = $1 AND tenant_id = $2 AND workspace_id = $3 AND status = 'active'`,
        [triggerId, tenantId, workspaceId],
      );
      return res.rows[0] ?? null;
    },

    async revokeSecretsForFlow({ tenantId, workspaceId, flowId }) {
      const res = await pool.query(
        `UPDATE flow_trigger_secrets SET status = 'revoked'
           WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3 AND status = 'active'`,
        [tenantId, workspaceId, flowId],
      );
      return { revoked: res.rowCount ?? 0 };
    },

    async upsertRegistration({ tenantId, workspaceId, flowId, version, triggerId, triggerType, triggerDef, topicRef, startOffsets, topicIdentity }) {
      // Persist the default during publication so the next boot has nothing to backfill.
      await pool.query(`INSERT INTO flow_trigger_pause_state (tenant_id,workspace_id,flow_id,paused)
        SELECT $1,$2,$3,COALESCE(bool_and(paused),false) FROM flow_trigger_registrations
        WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 ON CONFLICT DO NOTHING`,
      [tenantId, workspaceId, flowId]);
      const res = await pool.query(
        `INSERT INTO flow_trigger_registrations
           (flow_id, version, trigger_id, trigger_type, trigger_def, topic_ref, tenant_id, workspace_id, start_offsets, topic_identity, delivery_identity, paused)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,COALESCE((SELECT paused FROM flow_trigger_pause_state WHERE flow_id=$1 AND tenant_id=$7 AND workspace_id=$8),(SELECT bool_and(paused) FROM flow_trigger_registrations WHERE flow_id=$1 AND tenant_id=$7 AND workspace_id=$8),false))
         ON CONFLICT (trigger_id, tenant_id, workspace_id)
           DO UPDATE SET version = EXCLUDED.version, trigger_type = EXCLUDED.trigger_type,
                         trigger_def = EXCLUDED.trigger_def, topic_ref = EXCLUDED.topic_ref,
                         start_offsets = CASE WHEN flow_trigger_registrations.topic_identity IS NOT DISTINCT FROM EXCLUDED.topic_identity THEN COALESCE(flow_trigger_registrations.start_offsets,EXCLUDED.start_offsets) ELSE EXCLUDED.start_offsets END,
                         resume_after = CASE WHEN flow_trigger_registrations.topic_identity IS NOT DISTINCT FROM EXCLUDED.topic_identity THEN flow_trigger_registrations.resume_after ELSE NULL END,
                         delivery_identity = CASE WHEN flow_trigger_registrations.topic_identity IS NOT DISTINCT FROM EXCLUDED.topic_identity THEN flow_trigger_registrations.delivery_identity ELSE EXCLUDED.delivery_identity END,
                         topic_identity = EXCLUDED.topic_identity, paused = EXCLUDED.paused,
                         updated_at = now()
         RETURNING *`,
        [flowId, version, triggerId, triggerType, triggerDef ?? {}, topicRef ?? null, tenantId, workspaceId, startOffsets ?? null, topicIdentity ?? null],
      );
      return res.rows[0];
    },

    async deleteRegistrationsForFlow({ tenantId, workspaceId, flowId }) {
      await pool.query('DELETE FROM flow_trigger_pause_state WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId]);
      const res = await pool.query(
        `DELETE FROM flow_trigger_registrations WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3`,
        [tenantId, workspaceId, flowId],
      );
      return { removed: res.rowCount ?? 0 };
    },

    async findRegistrationsByTopic({ topicRef }) {
      const res = await pool.query(
        `SELECT r.* FROM flow_trigger_registrations r
           JOIN workspace_topics t ON t.tenant_id=r.tenant_id AND t.workspace_id=r.workspace_id AND t.physical_topic_name=r.topic_ref AND (r.topic_identity IS NULL OR t.id::text=r.topic_identity)
           WHERE r.trigger_type = 'platform_event' AND r.topic_ref = $1`,
        [topicRef],
      );
      return res.rows;
    },

    async resolveEventTopicIdentity({ tenantId, workspaceId, topic }) {
      return (await pool.query('SELECT id::text FROM workspace_topics WHERE tenant_id=$1 AND workspace_id=$2 AND topic_name=$3', [tenantId, workspaceId, topic])).rows[0]?.id;
    },
    async resolveEventTopic({ tenantId, workspaceId, topic }) {
      return (await pool.query('SELECT physical_topic_name FROM workspace_topics WHERE tenant_id=$1 AND workspace_id=$2 AND topic_name=$3', [tenantId, workspaceId, topic])).rows[0]?.physical_topic_name;
    },
    async listEventRegistrations({ tenantId = null, workspaceId = null, flowId = null } = {}) {
      return (await pool.query("SELECT * FROM flow_trigger_registrations WHERE trigger_type='platform_event' AND ($1::text IS NULL OR tenant_id=$1) AND ($2::text IS NULL OR workspace_id=$2) AND ($3::text IS NULL OR flow_id=$3)", [tenantId, workspaceId, flowId])).rows;
    },
    async pauseEvents({ tenantId, workspaceId, flowId, paused, offsets }) {
      await pool.query('INSERT INTO flow_trigger_pause_state (tenant_id,workspace_id,flow_id,paused) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,workspace_id,flow_id) DO UPDATE SET paused=EXCLUDED.paused', [tenantId, workspaceId, flowId, paused]);
      await pool.query('UPDATE flow_trigger_registrations SET paused=$4,resume_after=CASE WHEN $4 THEN resume_after WHEN $5::jsonb IS NULL THEN now() ELSE NULL END,start_offsets=COALESCE($5::jsonb->trigger_id,start_offsets) WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND paused IS DISTINCT FROM $4', [tenantId, workspaceId, flowId, paused, offsets ?? null]);
    },
    async removeObsoleteEvents({ tenantId, workspaceId, flowId, triggerIds }) {
      await pool.query("DELETE FROM flow_trigger_registrations WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_type='platform_event' AND NOT (trigger_id=ANY($4::text[]))", [tenantId, workspaceId, flowId, triggerIds]);
    },
    async listEventTopics() {
      const res = await pool.query(
        `SELECT DISTINCT r.topic_ref FROM flow_trigger_registrations r
           JOIN workspace_topics t ON t.tenant_id=r.tenant_id AND t.workspace_id=r.workspace_id AND t.physical_topic_name=r.topic_ref AND (r.topic_identity IS NULL OR t.id::text=r.topic_identity)
           WHERE r.trigger_type = 'platform_event' AND r.topic_ref IS NOT NULL`,
      );
      return res.rows.map((r) => r.topic_ref);
    },

    async deleteAllForTenant({ tenantId }) {
      await pool.query('DELETE FROM flow_trigger_pause_state WHERE tenant_id=$1', [tenantId]);
      const s = await pool.query(`DELETE FROM flow_trigger_secrets WHERE tenant_id = $1`, [tenantId]);
      const r = await pool.query(`DELETE FROM flow_trigger_registrations WHERE tenant_id = $1`, [tenantId]);
      return { removed: (s.rowCount ?? 0) + (r.rowCount ?? 0) };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Temporal Schedule gateway. Lazy-connect; a `scheduleClient` (from an injected Temporal client's
// `.schedule`) may be supplied directly in tests. Mirrors flow-executor's gateway.
// ---------------------------------------------------------------------------------------------

function createScheduleGateway({ temporalClient, getTemporalClient, logger }) {
  let connecting = null;

  async function client() {
    if (temporalClient) return temporalClient;
    if (getTemporalClient) {
      if (!connecting) {
        // Defer the factory so even a synchronous throw clears the assigned memo.
        connecting = Promise.resolve().then(() => getTemporalClient()).catch((err) => {
          connecting = null;
          logger?.error?.('[flow-trigger-registry] Temporal connect failed:', err);
          throw clientError('Temporal is unavailable', 503, 'TEMPORAL_UNAVAILABLE');
        });
      }
      return connecting;
    }
    throw clientError('Temporal is not configured', 503, 'TEMPORAL_UNAVAILABLE');
  }

  async function upsertSchedule({ scheduleId, cronExpression, overlap, catchupWindow, taskQueue, args, searchAttributes }) {
    const c = await client();
    const action = {
      type: 'startWorkflow',
      workflowType: WORKFLOW_TYPE,
      taskQueue,
      args: args ?? [],
      searchAttributes,
    };
    const spec = { cronExpressions: [cronExpression] };
    const policies = { overlap, catchupWindow };
    try {
      await c.schedule.create({ scheduleId, spec, action, policies });
      return { created: true };
    } catch (err) {
      // A schedule with this id already exists -> update it in place (preserves the schedule, swaps
      // the action target / spec) so there is no firing gap during a version swap (design.md D6).
      const handle = c.schedule.getHandle(scheduleId);
      await handle.update((prev) => ({
        ...prev,
        spec,
        action,
        policies: { ...(prev.policies ?? {}), ...policies },
      }));
      return { created: false, updated: true };
    }
  }

  async function deleteSchedule({ scheduleId }) {
    const c = await client();
    try {
      await c.schedule.getHandle(scheduleId).delete();
      return { deleted: true };
    } catch (err) {
      // Already absent -> idempotent no-op (no orphaned schedule remains, the spec invariant).
      logger?.error?.('[flow-trigger-registry] schedule delete (already absent?):', err?.message ?? err);
      return { deleted: false };
    }
  }

  // -- Management operations (change: add-flow-schedule-management-api / #680) ------------------
  // Operate on an EXISTING schedule by id. The id is always built upstream from the VERIFIED
  // tenant + the workspace-ownership-validated path (scheduleIdFor) — a foreign flow yields an id
  // that does not exist, so the Temporal handle methods throw ScheduleNotFoundError, which the
  // executor maps to 404 (existence is never revealed) via isScheduleNotFound (constructor-name
  // based, robust to the real SDK re-wrap). These wrappers re-raise the raw SDK error so the
  // executor can classify not-found vs. an unexpected fault (it never swallows a 500).

  // Fetch a schedule's description; null when Temporal reports it does not exist.
  async function describeSchedule({ scheduleId }) {
    const c = await client();
    try {
      return await c.schedule.getHandle(scheduleId).describe();
    } catch (err) {
      if (isScheduleNotFound(err)) return null;
      throw err;
    }
  }

  // Pause/unpause are idempotent on the Temporal side (pausing an already-paused schedule is a
  // no-op that still reports paused). They return the post-operation description so the caller can
  // surface the new state; null when the schedule does not exist. The whole pause-then-describe is
  // guarded so a not-found at EITHER step (incl. a delete racing between the two calls) maps to
  // null → 404, never an uncaught 500.
  async function pauseSchedule({ scheduleId, note }) {
    const c = await client();
    const handle = c.schedule.getHandle(scheduleId);
    try {
      await handle.pause(note);
      return await handle.describe();
    } catch (err) {
      if (isScheduleNotFound(err)) return null;
      throw err;
    }
  }

  async function unpauseSchedule({ scheduleId, note }) {
    const c = await client();
    const handle = c.schedule.getHandle(scheduleId);
    try {
      await handle.unpause(note);
      return await handle.describe();
    } catch (err) {
      if (isScheduleNotFound(err)) return null;
      throw err;
    }
  }

  // Request an immediate ad-hoc run. Returns true on success, false when the schedule is absent.
  async function triggerSchedule({ scheduleId, overlap }) {
    const c = await client();
    try {
      await c.schedule.getHandle(scheduleId).trigger(overlap);
      return true;
    } catch (err) {
      if (isScheduleNotFound(err)) return false;
      throw err;
    }
  }

  // List schedule summaries whose id begins with the given prefix. The prefix is the SOLE
  // isolation boundary: it is built from the verified tenant + validated workspace
  // (`{tenantId}:{workspaceId}:`), so a summary for any other tenant/workspace is filtered out
  // even though Temporal's list spans the whole namespace.
  async function listSchedulesByPrefix({ prefix }) {
    const c = await client();
    const out = [];
    for await (const summary of c.schedule.list()) {
      if (typeof summary?.scheduleId === 'string' && summary.scheduleId.startsWith(prefix)) {
        out.push(summary);
      }
    }
    return out;
  }

  return {
    upsertSchedule,
    deleteSchedule,
    describeSchedule,
    pauseSchedule,
    unpauseSchedule,
    triggerSchedule,
    listSchedulesByPrefix,
  };
}

// True when a Temporal SDK error denotes "schedule not found". This is the SOLE mechanism that maps
// a missing schedule (a no-cron flow OR a cross-tenant flow whose derived id does not exist) to a
// 404 — so it MUST recognise the REAL `@temporalio/client@1.18.1` not-found shape, not just a
// convenient fake. Against the real SDK the gRPC NOT_FOUND error is re-wrapped into a fresh
// `ScheduleNotFoundError(err.details ?? 'Schedule not found', scheduleId)` (schedule-client.js:353):
//   - the original gRPC `code` (5) is DROPPED in the re-wrap, so `err.code === 5` is unreliable;
//   - `err.name` is set to 'ScheduleNotFoundError' only via the class's prototype (the
//     `SymbolBasedInstanceOfError` decorator defines `name` on the prototype, NOT as an own
//     property), so `err.name` can be lost if the error is ever copied/serialised across a boundary.
// The ROBUST, import-free signal is therefore the constructor name, which survives both the re-wrap
// and a property copy. We do NOT statically import the class for an `instanceof` check: this module
// deliberately keeps `@temporalio/client` INJECTED (never statically imported) so it can load in the
// kind control-plane image, which does not bundle the Temporal client (flows are executor-only) —
// a static import would crash that boot. The remaining checks are narrow fallbacks; a genuine
// non-not-found Temporal fault must still fall through and surface as a 500 (never swallowed as 404).
function isScheduleNotFound(err) {
  if (!err) return false;
  // Primary: the typed class identity, retained even when `.name`/`.code` are not.
  if (err.constructor?.name === 'ScheduleNotFoundError') return true;
  // Fallback: the prototype-defined name (present on a live SDK instance).
  if (err.name === 'ScheduleNotFoundError') return true;
  // Fallback: gRPC status NOT_FOUND === 5 (carried as `code` on a raw ServiceError, pre re-wrap).
  if (err.code === 5) return true;
  // Fallback: a narrow message probe (the SDK default message / explicit "schedule not found").
  // Kept specific on purpose — a bare "not found" could swallow an unrelated fault and hide it as a
  // 404, so it is NOT matched.
  const message = String(err.message ?? '').toLowerCase();
  return message.includes('schedule not found') || message.includes('no schedule');
}

// ---------------------------------------------------------------------------------------------
// The registry.
// ---------------------------------------------------------------------------------------------

// The master key used to AES-256-GCM-encrypt per-trigger webhook HMAC secrets at rest. A real key
// MUST be supplied via FLOW_TRIGGER_SECRET_KEY (or injected). When it is absent we FAIL CLOSED in
// production — returning null so trigger-secret operations are refused — instead of silently
// encrypting with a publicly-known constant; only a non-production profile falls back to the
// well-known dev key so local/test runs keep working (#636).
const DEV_TRIGGER_SECRET_KEY = 'flow-trigger-dev-master-key';
export function resolveTriggerSecretKey() {
  const configured = process.env.FLOW_TRIGGER_SECRET_KEY;
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') return null;
  return DEV_TRIGGER_SECRET_KEY;
}

export function createFlowTriggerRegistry({
  store = createTriggerStore(),
  // Injected Temporal client (its `.schedule` is the ScheduleClient) OR a connect factory.
  // The schedule gateway shares pending attempts, retains success and discards failures.
  temporalClient,
  getTemporalClient,
  temporalTaskQueue = 'flows-main',
  nativeScheduleGateway,
  // Master key for encrypting per-trigger HMAC secrets at rest with the executor-local codec.
  // Resolved fail-closed (#636): a real key MUST be supplied via FLOW_TRIGGER_SECRET_KEY in
  // production; absent it, this is null and trigger-secret operations are refused (never a
  // hardcoded default). A non-production profile falls back to the dev key for local/test runs.
  secretMasterKey = resolveTriggerSecretKey(),
  // Kafka consumer factory: () => consumer with subscribe/run/stop. Injected so the registry can be
  // exercised without a live broker (tests) and so production threads the real KafkaJS consumer.
  kafkaConsumerFactory,
  getTopicOffsets,
  // Starts a flow execution for a matched platform event. Supplied by flow-executor so all
  // StartWorkflowExecution calls (and triggerType stamping) stay in one place.
  startTriggeredExecution,
  prepareEventStart, sendEventStart, acceptEventStart,
  maxDeferMs = 600000,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  logger = console,
} = {}) {
  const schedules = nativeScheduleGateway ?? createScheduleGateway({ temporalClient, getTemporalClient, logger });
  let consumer = null;
  let consumerSubscriptions = new Set();
  const deferred = new Map();
  const deliveries = store.deliveries ?? createEventDeliveryStore();
  const deliverEvent = createEventDeliveryHandler({ store: deliveries,
    prepare: prepareEventStart, send: sendEventStart, accept: acceptEventStart, start: startTriggeredExecution,
    now, maxDeferMs: Math.min(maxDeferMs, 600000), logger });

  function clearResumeTimers() {
    for (const state of deferred.values()) {
      if (state.timer != null) timers.clearTimeout(state.timer);
      state.timer = null;
      // KafkaJS retains paused partitions across stop/run on the same consumer. Unpause after
      // stopping so re-subscription can read the persisted denied offset again.
      state.resume?.();
      state.resume = null;
    }
  }

  // -- Cron -----------------------------------------------------------------------------------

  async function registerCronTrigger({ identity, flowId, version, trigger }) {
    if (nativeScheduleGateway) return; // Written atomically by the publisher, never by a late sync.
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    const opts = trigger.options ?? {};
    return schedules.upsertSchedule({
      scheduleId,
      cronExpression: trigger.schedule,
      // Map the DSL overlap option (lowercase friendly name) to the SDK's UPPERCASE enum.
      overlap: mapOverlapPolicy(opts.overlap ?? DEFAULT_OVERLAP),
      catchupWindow: opts.catchupWindow ?? DEFAULT_CATCHUP_WINDOW,
      taskQueue: temporalTaskQueue,
      // The cron schedule fires the interpreter with the tenant envelope + triggerType=cron.
      args: [{ tenant: { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, flowVersion: String(version) } }],
      searchAttributes: {
        tenantId: [identity.tenantId],
        workspaceId: [identity.workspaceId],
        flowId: [flowId],
        flowVersion: [String(version)],
        triggerType: [TRIGGER_TYPES.CRON],
      },
    });
  }

  // -- Webhook --------------------------------------------------------------------------------

  async function registerWebhookTrigger({ identity, flowId, trigger }) {
    // Fail closed (#636): never encrypt a trigger secret with a hardcoded/absent key. In production
    // without FLOW_TRIGGER_SECRET_KEY, refuse the operation rather than persist a secret encrypted
    // with a publicly-known constant.
    if (!secretMasterKey) {
      throw Object.assign(new Error('FLOW_TRIGGER_SECRET_KEY is not configured; webhook trigger registration is refused'),
        { statusCode: 503, code: 'TRIGGER_SECRET_KEY_UNCONFIGURED' });
    }
    const triggerId = triggerIdFor(flowId, trigger);
    const secret = generateSigningSecret();
    const { cipher, iv } = encryptFlowTriggerSecret(secret, secretMasterKey);
    await store.upsertSecret({
      tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, triggerId, cipher, iv,
    });
    // The plaintext secret is returned ONCE at publish — never persisted in plaintext, never
    // re-derivable from storage.
    return { triggerId, secret };
  }

  // Load + verify an inbound webhook signature for a trigger. Returns true ONLY when an active
  // secret exists for (triggerId, tenantId, workspaceId) AND the signature matches. A missing
  // secret, a foreign tenant, or a bad signature all return false (fail-closed, no run started).
  async function verifyWebhook({ identity, triggerId, rawBody, signatureHeader }) {
    if (!signatureHeader) return false;
    // Fail closed (#636): with no configured master key there is nothing to decrypt the stored
    // secret against, so no signature can be trusted — refuse (no run started).
    if (!secretMasterKey) return false;
    const row = await store.getSecret({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, triggerId });
    if (!row) return false;
    let secret;
    try {
      secret = decryptFlowTriggerSecret(row.cipher, row.iv, secretMasterKey);
    } catch {
      return false;
    }
    return verifyIncomingWebhook(rawBody, signatureHeader, secret);
  }

  // -- Platform event -------------------------------------------------------------------------

  async function captureEventTriggers(flowId, triggers, identity) {
    const offsets = {};
    for (const trigger of triggers ?? []) {
      if (trigger.kind !== 'platform-event') continue;
      const topic = validateEventTrigger(trigger);
      const topicRef = store.resolveEventTopic ? await store.resolveEventTopic({ ...identity, topic }) : physicalTopicForTrigger(identity.tenantId, identity.workspaceId, trigger);
      if (!topicRef || topicRef.startsWith('__')) throw clientError('Workspace topic not found', 422, 'INVALID_EVENT_TOPIC');
      if (getTopicOffsets) offsets[triggerIdFor(flowId, trigger)] = await getTopicOffsets(topicRef);
    }
    return offsets;
  }

  async function registerEventTrigger({ identity, flowId, version, trigger }) {
    const topic = validateEventTrigger(trigger);
    const triggerId = triggerIdFor(flowId, trigger);
    const topicRef = store.resolveEventTopic
      ? await store.resolveEventTopic({ ...identity, topic })
      : physicalTopicForTrigger(identity.tenantId, identity.workspaceId, trigger);
    if (!topicRef || topicRef.startsWith('__')) throw clientError('Workspace topic not found', 422, 'INVALID_EVENT_TOPIC');
    await store.upsertRegistration({
      tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version, triggerId,
      triggerType: TRIGGER_TYPES.PLATFORM_EVENT, triggerDef: trigger, topicRef,
      topicIdentity: await store.resolveEventTopicIdentity?.({ ...identity, topic }),
      startOffsets: getTopicOffsets ? await getTopicOffsets(topicRef) : undefined,
    });
    await refreshConsumerSubscriptions();
    return { triggerId, topicRef };
  }

  // (Re)subscribe the consumer to the current union of registered platform-event topics. Called on
  // every register/deregister so newly added topics are picked up (design.md risk: subscription
  // drift). A no-op when no consumer factory is wired (no-broker test/dev mode).
  let refreshing = Promise.resolve();
  function refreshConsumerSubscriptions() {
    const next = refreshing.then(refreshSubscriptions);
    refreshing = next.catch(() => {});
    return next;
  }
  async function refreshSubscriptions() {
    try { await deliveries.cleanup?.(now()); }
    catch (error) { logger.error?.('[flow-trigger-registry] delivery cleanup failed:', error.message); }
    if (!kafkaConsumerFactory) return;
    const topics = await store.listEventTopics();
    const wanted = new Set(topics);
    // Subscription set unchanged -> nothing to do.
    if (wanted.size === consumerSubscriptions.size && [...wanted].every((t) => consumerSubscriptions.has(t))) {
      return;
    }
    if (wanted.size === 0) {
      const previous = consumer;
      consumer = null;
      consumerSubscriptions = new Set();
      clearResumeTimers();
      await previous?.stop?.();
      await previous?.disconnect?.();
      return;
    }
    // Probe before teardown: retrying an unavailable topic must leave healthy listeners live.
    const available = new Set(wanted);
    while (available.size) {
      const candidate = await kafkaConsumerFactory();
      let failedTopic;
      try {
        // KafkaJS remembers a topic even when subscribe rejects. Discard that consumer
        // and rebuild without the failed topic rather than running a contaminated set.
        for (const topic of available) {
          try { await candidate.subscribe({ topics: [topic] }); }
          catch (error) {
            logger.error?.('[flow-trigger-registry] topic subscription failed:', topic, error.message);
            failedTopic = topic;
            break;
          }
        }
        if (failedTopic) {
          await candidate.disconnect?.();
          available.delete(failedTopic);
          continue;
        }
        if (available.size === consumerSubscriptions.size && [...available].every(topic => consumerSubscriptions.has(topic))) {
          await candidate.disconnect?.();
          return;
        }
        // Clear recorded state before teardown so a failed replacement is rebuilt next time.
        const previous = consumer;
        consumer = null;
        consumerSubscriptions = new Set();
        clearResumeTimers();
        await previous?.stop?.();
        await previous?.disconnect?.();
        consumer = candidate;
        const startOffsets = {};
        for (const topic of available) {
          const offsets = startOffsets[topic] = {};
          const rows = await store.findRegistrationsByTopic({ topicRef: topic });
          const partitions = new Set(rows.flatMap(row => Object.keys(row.start_offsets ?? {})));
          for (const partition of partitions) {
            // Legacy registrations without a watermark must retain their timestamp boundary.
            offsets[partition] = rows.reduce((lowest, reg) => {
              const offset = reg.start_offsets?.[partition] ?? '0';
              return lowest == null || BigInt(offset) < BigInt(lowest) ? offset : lowest;
            }, null);
          }
        }
        await candidate.run({ eachMessage: onConsumerMessage, startOffsets });
        consumerSubscriptions = available;
        return;
      } catch (error) {
        if (consumer === candidate) { consumer = null; consumerSubscriptions = new Set(); }
        await candidate.disconnect?.();
        throw error;
      }
    }
    // Every wanted topic is unavailable; stop subscriptions that are no longer wanted.
    const previous = consumer;
    consumer = null;
    consumerSubscriptions = new Set();
    clearResumeTimers();
    await previous?.stop?.();
    await previous?.disconnect?.();
  }

  // Each consumed Kafka message: look up the registered platform-event trigger(s) for the message's
  // physical topic and start the bound flow. The topic ALREADY embeds tenantId/workspaceId so the
  // lookup can never cross tenants (structural isolation). Dedup key from topic+partition+offset so
  // a redelivered offset starts at most one execution (Temporal workflow-id uniqueness).
  async function commitMessage(topic, partition, offset) {
    try {
      await consumer?.commitOffsets?.([{ topic, partition, offset }]);
      return true;
    } catch (err) {
      logger?.error?.('[flow-trigger-registry] consumer commit failed:', err?.message ?? err);
      return false; // A replay after a failed acknowledgement is deduplicated by workflow id.
    }
  }

  async function onConsumerMessage({ topic, partition, message, pause }) {
    const key = JSON.stringify([topic, partition, message.offset]);
    const delays = [];
    const deliveredKeys = [];
    try {
      const matches = await store.findRegistrationsByTopic({ topicRef: topic });
      for (const reg of matches) {
        try {
          const delay = await deliverEvent(reg, { topic, partition, message });
          if (delay) delays.push(delay);
          else deliveredKeys.push(eventDeliveryKey(reg, topic, partition, message.offset));
        } catch (error) {
          logger?.error?.('[flow-trigger-registry] delivery checkpoint failed:', error?.message);
          delays.push(1000);
        }
      }
    } catch (error) {
      logger?.error?.('[flow-trigger-registry] registration lookup failed:', error?.message);
      delays.push(1000);
    }
    const state = deferred.get(key);
    if (delays.length) {
      const pending = state ?? {};
      const delay = Math.min(...delays);
      deferred.set(key, pending);
      // Persist the denied offset as the NEXT read position, even on a partition with no prior
      // commit. Never acknowledge offset+1 while any registration is quota-denied.
      await commitMessage(topic, partition, message.offset);
      try {
        consumer.seek({ topic, partition, offset: message.offset });
      } catch (err) {
        logger?.error?.('[flow-trigger-registry] consumer seek failed:', err?.message ?? err);
      }
      // Never throw on deferral: KafkaJS would restart its runner. The returned resume function
      // affects only this partition; later offsets remain held behind this message.
      try {
        if (pending.timer != null) timers.clearTimeout(pending.timer);
        pending.resume = pause();
        pending.timer = timers.setTimeout(() => {
          pending.timer = null;
          pending.resume?.();
          pending.resume = null;
        }, delay);
        pending.timer?.unref?.();
      } catch (err) {
        logger?.error?.('[flow-trigger-registry] consumer pause failed:', err?.message ?? err);
      }
      return;
    }
    if (state?.timer != null) timers.clearTimeout(state.timer);
    deferred.delete(key);
    if (await commitMessage(topic, partition, (BigInt(message.offset) + 1n).toString())) await deliveries.acknowledge?.(deliveredKeys, now());
  }

  // -- Public lifecycle -----------------------------------------------------------------------

  // Register all triggers declared in a freshly published version. Cron -> Temporal Schedule;
  // webhook -> secret (returned once); platform-event -> registration row + consumer refresh.
  async function registerTriggers(flowId, version, triggerDefs, identity) {
    const result = { cron: [], webhooks: [], events: [] };
    const publicationOwnsEvents = store.publicationOwnsEvents;
    if (publicationOwnsEvents) {
      // Publication owns these rows under the flow lock in its transaction. A delayed
      // callback only refreshes subscriptions; it cannot restore an old or deleted flow.
      const rows = await store.listEventRegistrations({ ...identity, flowId });
      result.events = rows.filter(row => String(row.version) === String(version))
        .map(row => ({ triggerId: row.trigger_id, topicRef: row.topic_ref }));
    }
    for (const trigger of triggerDefs ?? []) {
      const kind = trigger?.kind;
      if (kind === 'cron' && !nativeScheduleGateway) {
        await registerCronTrigger({ identity, flowId, version, trigger });
        result.cron.push(scheduleIdFor(identity.tenantId, identity.workspaceId, flowId));
      } else if (kind === 'webhook' && !nativeScheduleGateway) {
        result.webhooks.push(await registerWebhookTrigger({ identity, flowId, trigger }));
      } else if (kind === 'platform-event' && !publicationOwnsEvents) {
        result.events.push(await registerEventTrigger({ identity, flowId, version, trigger }));
      }
    }
    if (!publicationOwnsEvents) await store.removeObsoleteEvents?.({ ...identity, flowId, triggerIds: result.events.map(event => event.triggerId) });
    if (publicationOwnsEvents) {
      // Rows are already committed. Broker recovery must not fail publication or
      // delay the one-time webhook secret response; the periodic refresh retries.
      void refreshConsumerSubscriptions().catch(error => logger.error?.('[flow-triggers] refresh failed', error.code));
    } else await refreshConsumerSubscriptions();
    return result;
  }

  // Remove ALL trigger artifacts for a flow: delete the Temporal Schedule, revoke webhook secrets,
  // delete registration rows, refresh the consumer. Used on unpublish + delete (no orphans).
  async function deregisterTriggers(flowId, identity) {
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    let scheduleResult = { deleted: false };
    try {
      if (!nativeScheduleGateway) scheduleResult = await schedules.deleteSchedule({ scheduleId });
    } catch (err) {
      logger?.error?.('[flow-trigger-registry] deregister schedule failed:', err?.message ?? err);
    }
    const revoked = await store.revokeSecretsForFlow({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
    const removed = await store.deleteRegistrationsForFlow({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
    await refreshConsumerSubscriptions();
    return { scheduleId, scheduleDeleted: scheduleResult.deleted, secretsRevoked: revoked.revoked, registrationsRemoved: removed.removed };
  }

  // Atomically replace version N's trigger registrations with version N+1's. The Temporal Schedule
  // is UPDATED in place (not delete+create) so there is no firing gap; registration rows are
  // upserted to the new version; webhook secrets are rotated. In-flight version-N executions are
  // NOT cancelled — they hold their own pinned version (add-flows-dsl-interpreter-worker pinning).
  async function swapTriggers(flowId, prevVersion, nextVersion, triggerDefs, identity) {
    // registerTriggers' upserts ARE the atomic swap: schedule upsert preserves the schedule and
    // changes the action target to nextVersion; registration upsert flips the version column;
    // webhook secret upsert rotates the secret. No deregister-then-register window.
    return registerTriggers(flowId, nextVersion, triggerDefs, identity);
  }

  // Teardown seam consumed by packages/provisioning-orchestrator workflows-applier: remove every
  // trigger artifact for a tenant (schedules are removed per-flow elsewhere; here we purge the
  // tenant's secret + registration rows). Returns { removed } for the applier's resource result.
  async function removeTriggerArtifacts(tenantId) {
    return store.deleteAllForTenant({ tenantId });
  }

  async function close() {
    try { await consumer?.stop?.(); } catch { /* best-effort */ }
    clearResumeTimers();
    deferred.clear();
    try { await consumer?.disconnect?.(); } catch { /* best-effort */ }
    await deliveries.close?.();
    consumer = null;
    consumerSubscriptions = new Set();
  }

  return {
    registerTriggers,
    captureEventTriggers,
    deregisterTriggers,
    swapTriggers,
    verifyWebhook: nativeScheduleGateway ? undefined : verifyWebhook,
    removeTriggerArtifacts,
    // Schedule-management gateway (change: add-flow-schedule-management-api / #680). The executor
    // reaches Temporal Schedule describe/pause/unpause/trigger/list through this; the registry owns
    // the (lazy) Temporal client so all schedule I/O stays in one place.
    scheduleGateway: nativeScheduleGateway ? eventScheduleGateway(schedules, store, getTopicOffsets) : schedules,
    // Exposed for the consumer-refresh-on-boot path and tests.
    refreshConsumerSubscriptions,
    store,
    close,
  };
}

// Event-only flows use the same schedule management surface as cron flows.
function eventScheduleGateway(gateway, store, getTopicOffsets) {
  const scope = id => { const [tenantId, workspaceId, ...flow] = id.split(':'); return { tenantId, workspaceId, flowId: flow.join(':') }; };
  const describe = (id, rows) => rows.length ? { scheduleId: id, state: { paused: rows.every(row => row.paused) }, spec: { cronExpressions: [] }, info: { nextActionTimes: [] } } : null;
  return { ...gateway,
    async describeSchedule(args) {
      return await gateway.describeSchedule(args) ?? describe(args.scheduleId, await store.listEventRegistrations(scope(args.scheduleId)));
    },
    async listSchedulesByPrefix(args) {
      const schedules = await gateway.listSchedulesByPrefix(args);
      const [tenantId, workspaceId] = args.prefix.split(':');
      const grouped = new Map();
      for (const row of await store.listEventRegistrations({ tenantId, workspaceId })) {
        const id = scheduleIdFor(tenantId, workspaceId, row.flow_id);
        grouped.set(id, [...(grouped.get(id) ?? []), row]);
      }
      for (const [id, rows] of grouped) if (!schedules.some(row => row.scheduleId === id)) schedules.push(describe(id, rows));
      return schedules;
    },
    async pauseSchedule(args) {
      const current = await gateway.pauseSchedule(args);
      await store.pauseEvents({ ...scope(args.scheduleId), paused: true });
      return current ?? describe(args.scheduleId, await store.listEventRegistrations(scope(args.scheduleId)));
    },
    async unpauseSchedule(args) {
      const offsets = getTopicOffsets ? {} : undefined;
      if (offsets) for (const row of (await store.listEventRegistrations(scope(args.scheduleId))).filter(row => row.paused)) offsets[row.trigger_id] = await getTopicOffsets(row.topic_ref);
      const current = await gateway.unpauseSchedule(args);
      await store.pauseEvents({ ...scope(args.scheduleId), paused: false, offsets });
      return current ?? describe(args.scheduleId, await store.listEventRegistrations(scope(args.scheduleId)));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Boot wiring (change: add-event-trigger-integration / #564).
//
// The SINGLE place a process boots the platform-event trigger plane. It (1) constructs the
// registry sharing the executor's Temporal client + Kafka consumer factory, (2) attaches it to the
// flow executor (so a publish registers triggers and a delete deregisters them), and CRUCIALLY
// (3) STARTS the Kafka consumer for ALREADY-REGISTERED platform-event triggers on boot.
//
// Why (3) matters: registerEventTrigger only refreshes the consumer when a NEW trigger is published
// IN THIS PROCESS. A flow published in a PRIOR process (the live scenario: publish flow, restart /
// roll the pod, then publish an event) leaves a flow_trigger_registrations row but a DORMANT
// consumer — so the matching event is consumed by no one and starts no execution (the live-campaign
// gap, audit/live-campaign/evidence/23-events-functions.md). refreshConsumerSubscriptions() on boot
// re-subscribes to the union of persisted registrations and starts the run loop, closing the gap.
//
// The store query needs its table; the caller is expected to have run ensureSchema() (main.mjs does
// it for the flow executor's metadata pool). The boot refresh is best-effort: a broker outage at
// boot logs and does not crash the process — a later publish re-attempts the subscription.
export async function wireFlowTriggers({
  flowExecutor,
  store = createTriggerStore(),
  temporalClient,
  getTemporalClient,
  temporalTaskQueue = 'flows-main',
  nativeScheduleGateway,
  secretMasterKey,
  kafkaConsumerFactory, getTopicOffsets,
  prepareEventStart, sendEventStart, acceptEventStart,
  logger = console,
} = {}) {
  const registry = createFlowTriggerRegistry({
    store,
    temporalClient,
    getTemporalClient,
    temporalTaskQueue,
    nativeScheduleGateway,
    secretMasterKey,
    kafkaConsumerFactory, getTopicOffsets,
    prepareEventStart, sendEventStart, acceptEventStart,
    // The platform-event consumer starts the bound flow through the executor's single start path.
    startTriggeredExecution: (args) => flowExecutor.startTriggeredExecution(args),
    logger,
  });
  flowExecutor.setTriggerRegistry(registry);
  // Start the consumer for registrations that already exist (a process restart / rolled pod). A
  // no-op when no consumer factory is wired (no-broker dev/test) or no registrations exist yet.
  try {
    await registry.refreshConsumerSubscriptions();
  } catch (err) {
    logger?.error?.('[flow-trigger-registry] boot consumer subscription failed (will retry on next publish):', err?.message ?? err);
  }
  const refreshTimer = setInterval(() => registry.refreshConsumerSubscriptions().catch(error => logger.error?.('[flow-triggers] refresh failed', error.code)), 10000);
  refreshTimer.unref();
  const close = registry.close;
  registry.close = async () => { clearInterval(refreshTimer); await close(); };
  return registry;
}

export { WORKFLOW_TYPE };

// Pause state survives publication changes between cron and event triggers.
async function ensureFlowPauseSchema(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-trigger-pause-schema',0))");
  await client.query(`CREATE TABLE IF NOT EXISTS flow_trigger_pause_state (
    tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL, paused boolean NOT NULL,
    PRIMARY KEY (tenant_id,workspace_id,flow_id))`);
  await client.query(`ALTER TABLE flow_trigger_pause_state ENABLE ROW LEVEL SECURITY;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='flow_trigger_pause_state' AND policyname='flow_trigger_pause_scope') THEN
        CREATE POLICY flow_trigger_pause_scope ON flow_trigger_pause_state USING
          (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true))
          WITH CHECK (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true));
      END IF;
      IF EXISTS (SELECT FROM pg_roles WHERE rolname='falcone_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON flow_trigger_pause_state TO falcone_app;
      END IF;
    END $$;
    REVOKE ALL ON flow_trigger_pause_state FROM PUBLIC`);
}

// Native schedules use the metadata database. Network calls never hold a pool connection.
export async function ensureNativeScheduleSchema(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize replica bootstraps and expose the tables only after RLS is installed.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':flow-native-schedules',0))");
    await client.query(`CREATE TABLE IF NOT EXISTS flow_schedules (
      tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL, trigger_id text NOT NULL,
      version integer NOT NULL, cron text NOT NULL, timezone text NOT NULL DEFAULT 'UTC',
      catchup_ms integer NOT NULL DEFAULT 60000, paused boolean NOT NULL DEFAULT false,
      next_run_at timestamptz NOT NULL, last_planned_at timestamptz, last_result text, last_run_id text,
      PRIMARY KEY (tenant_id, workspace_id, flow_id, trigger_id));
      CREATE INDEX IF NOT EXISTS flow_schedules_due ON flow_schedules(next_run_at) WHERE NOT paused;
      CREATE TABLE IF NOT EXISTS flow_schedule_state (
        tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL,
        pending jsonb, active jsonb, PRIMARY KEY (tenant_id, workspace_id, flow_id));
      ALTER TABLE flow_schedule_state ADD COLUMN IF NOT EXISTS preparation_retry_at timestamptz;
      CREATE TABLE IF NOT EXISTS flow_schedule_occurrences (
        tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL, trigger_id text NOT NULL,
        planned_at timestamptz NOT NULL, result text NOT NULL, run_id text,
        PRIMARY KEY (tenant_id, workspace_id, flow_id, trigger_id, planned_at));
      CREATE INDEX IF NOT EXISTS flow_schedule_occurrences_age ON flow_schedule_occurrences(planned_at);
      CREATE INDEX IF NOT EXISTS flow_schedule_occurrences_run ON flow_schedule_occurrences
        (tenant_id,workspace_id,flow_id,planned_at DESC) WHERE run_id IS NOT NULL;`);
    await ensureFlowPauseSchema(client);
    await client.query(`INSERT INTO flow_trigger_pause_state SELECT tenant_id,workspace_id,flow_id,bool_and(paused) FROM flow_schedules GROUP BY tenant_id,workspace_id,flow_id ON CONFLICT DO NOTHING`);
    for (const table of ['flow_schedules', 'flow_schedule_state', 'flow_schedule_occurrences']) {
      await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await client.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_policies WHERE schemaname=current_schema() AND tablename='${table}' AND policyname='flow_schedule_scope') THEN
          CREATE POLICY flow_schedule_scope ON ${table} USING
            (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true))
            WITH CHECK (tenant_id=current_setting('app.tenant_id', true) AND workspace_id=current_setting('app.workspace_id', true));
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname='falcone_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO falcone_app;
        END IF;
      END $$`);
      await client.query(`REVOKE ALL ON ${table} FROM PUBLIC`);
    }

    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

// Called with the publisher's transaction, after locking the flow definition.
export async function syncNativeSchedules(client, scope, version, triggers, now = Date.now()) {
  const { tenantId, workspaceId, flowId } = scope;
  // Validate legacy publications before changing any schedule rows.
  for (const trigger of triggers ?? []) {
    if (trigger.kind !== 'cron') continue;
    try {
      if (trigger.options?.overlap !== undefined && trigger.options.overlap !== 'skip') throw new Error('Native cron supports only options.overlap "skip"');
      parseFlowCron(trigger.schedule, trigger.options?.timezone ?? 'UTC');
      flowCatchupMs(trigger.options?.catchupWindow);
    } catch (error) { throw clientError(error.message, 422, 'FLOW_VALIDATION_FAILED'); }
  }
  const ids = [], counts = new Map();
  // Persist the default during publication, so startup's legacy pause-state backfill
  // does not change rows when a current database is restored.
  if ((triggers ?? []).some(trigger => trigger.kind === 'cron')) {
    await client.query(`INSERT INTO flow_trigger_pause_state (tenant_id,workspace_id,flow_id,paused)
      VALUES ($1,$2,$3,false) ON CONFLICT DO NOTHING`, [tenantId, workspaceId, flowId]);
  }
  const paused = (await client.query('SELECT paused FROM flow_trigger_pause_state WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId])).rows[0]?.paused === true;
  for (const trigger of triggers ?? []) {
    if (trigger.kind !== 'cron') continue;
    const baseId = triggerIdFor(flowId, trigger), ordinal = counts.get(baseId) ?? 0;
    counts.set(baseId, ordinal + 1);
    const id = ordinal ? `${baseId}:${ordinal}` : baseId, timezone = trigger.options?.timezone ?? 'UTC';
    ids.push(id);
    await client.query(`INSERT INTO flow_schedules
      (tenant_id,workspace_id,flow_id,trigger_id,version,cron,timezone,catchup_ms,next_run_at,paused)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (tenant_id,workspace_id,flow_id,trigger_id) DO UPDATE SET
        version=EXCLUDED.version, cron=EXCLUDED.cron, timezone=EXCLUDED.timezone, catchup_ms=EXCLUDED.catchup_ms, paused=EXCLUDED.paused,
        next_run_at=CASE WHEN flow_schedules.timezone=EXCLUDED.timezone THEN flow_schedules.next_run_at ELSE EXCLUDED.next_run_at END`,
    [tenantId, workspaceId, flowId, id, version, trigger.schedule, timezone,
      flowCatchupMs(trigger.options?.catchupWindow), nextFlowCron(trigger.schedule, timezone, now), paused]);
  }
  await client.query(`DELETE FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND NOT (trigger_id=ANY($4::text[]))`, [tenantId, workspaceId, flowId, ids]);
}

export function createNativeScheduleRunner({ pool, prepare, send, accept, status, cancel, now = Date.now, logger = console }) {
  const metricEvents = new WeakMap();
  const scope = row => [row.tenant_id, row.workspace_id, row.flow_id];
  const identity = row => ({ tenantId: row.tenant_id, workspaceId: row.workspace_id, actorId: 'flow-scheduler', roleName: 'service' });
  async function transaction(row, callback) {
    const client = await pool.connect();
    try {
      metricEvents.set(client, []);
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.workspace_id',$2,true)", scope(row).slice(0, 2));
      const flow = (await client.query(`SELECT * FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 FOR UPDATE`, scope(row))).rows[0];
      await client.query(`INSERT INTO flow_schedule_state (tenant_id,workspace_id,flow_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, scope(row));
      const state = (await client.query(`SELECT * FROM flow_schedule_state WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 FOR UPDATE`, scope(row))).rows[0];
      const result = await callback(client, flow, state);
      await client.query('COMMIT');
      for (const record of metricEvents.get(client) ?? []) record();
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async function outcome(client, row, planned, result, runId = null, manual = false) {
    const inserted = await client.query(`INSERT INTO flow_schedule_occurrences (tenant_id,workspace_id,flow_id,trigger_id,planned_at,result,run_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [...scope(row), row.trigger_id, planned, result, runId]);
    if (inserted.rowCount === 1) metricEvents.get(client)?.push(() => {
      if (result === 'started') {
        if (!manual) recordScheduledStartDelay((now() - +new Date(planned)) / 1000);
      } else recordFlowStartRejected('cron', result === 'skipped' ? 'overlap' : flowStartRejectionReason(result));
    });
    await client.query(`UPDATE flow_schedules SET
        last_result=CASE WHEN last_planned_at IS NULL OR last_planned_at <= $5 THEN $6 ELSE last_result END,
        last_planned_at=GREATEST(last_planned_at,$5),last_run_id=COALESCE($7,last_run_id)
      WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4`, [...scope(row), row.trigger_id, planned, result, runId]);
  }
  async function settle(row) {
    const pending = row.pending;
    if (!pending) return;
    const permitted = await transaction(row, async (client, flow, state) => {
      if (state.pending?.key !== pending.key) return false;
      const schedule = (await client.query(`SELECT paused,version FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4`, [...scope(row), pending.triggerId])).rows[0];
      return +new Date(pending.startBefore) <= now() || (!state.pending.suspended && flow && flow.published_version === pending.version && schedule && (pending.manual || !schedule.paused) && schedule.version === pending.version);
    });
    if (!permitted) return;
    let receipt, result;
    try {
      receipt = await send(pending.prepared);
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500 || error.statusCode === 429) return;
      result = error.code === 'START_EXPIRED' ? 'missed' : error.reason ?? error.code ?? 'START_REFUSED';
    }
    if (receipt) {
      // Receipt persistence failures never turn an accepted run into a refusal.
      try { await accept(pending.prepared, receipt); } catch { return; }
      result = 'started';
    }
    await transaction(row, async (client, _flow, state) => {
      if (state.pending?.key !== pending.key) return;
      await outcome(client, { ...row, trigger_id: pending.triggerId }, pending.planned, result, receipt?.runId, pending.manual);
      await client.query(`UPDATE flow_schedule_state SET pending=NULL,active=$4 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3`,
        [...scope(row), receipt ? { prepared: pending.prepared, receipt } : null]);
    });
    return result;
  }
  async function reconcileActive(row) {
    if (!row.active) return;
    const params = row.active;
    const flow = (await pool.query(`SELECT flow_id FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3`, scope(row))).rows[0];
    if (!flow) {
      try { await cancel(params.prepared, params.receipt); }
      catch (error) { if (error.statusCode !== 404) throw error; }
    }
    const current = await status(params.prepared, params.receipt);
    if (current === 'Running' || current === 'Cancelling') return;
    await transaction(row, async (client, _flow, state) => {
      if (state.active?.receipt.runId === params.receipt.runId) await client.query(`UPDATE flow_schedule_state SET active=NULL WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3`, scope(row));
    });
  }
  async function due(row, statusUnknown = false) {
    // Admission may query quota/credential stores and the engine, with no checked-out connection.
    let prepared, preparationError;
    const snapshot = (await pool.query('SELECT pending,active FROM flow_schedule_state WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', scope(row))).rows[0];
    try {
      if (!snapshot?.pending && !snapshot?.active && await transaction(row, async (client, flow, state) => {
        if (!flow || state.pending || state.active || +state.preparation_retry_at > now()) return false;
        const current = (await client.query('SELECT * FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4', [...scope(row), row.trigger_id])).rows[0];
        if (!current || current.paused || current.version !== row.version || flow.published_version !== current.version || +current.next_run_at > now()) return false;
        let planned = current.next_run_at;
        let next = nextFlowCron(current.cron, current.timezone, planned);
        while (+next <= now()) { planned = next; next = nextFlowCron(current.cron, current.timezone, planned); }
        if (Math.min(+next, +planned + current.catchup_ms) <= now()) return false;
        // Share the preparation backoff across pods; expiry is still evaluated on every pass.
        await client.query('UPDATE flow_schedule_state SET preparation_retry_at=$4 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [...scope(row), new Date(now() + 10000)]);
        return true;
      })) prepared = await prepare({ identity: identity(row), startedActor: row.trigger_id, flowId: row.flow_id, version: row.version, triggerType: 'cron' });
    } catch (error) { preparationError = error; }
    await transaction(row, async (client, flow, state) => {
      const current = (await client.query(`SELECT * FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4 FOR UPDATE SKIP LOCKED`, [...scope(row), row.trigger_id])).rows[0];
      if (!current || current.version !== row.version || current.paused || +current.next_run_at > now() || !flow || flow.published_version !== current.version) return;
      let planned = current.next_run_at;
      let next = nextFlowCron(current.cron, current.timezone, planned);
      // An open start skips every due instant, including the backlog from an outage.
      while (+next <= now()) {
        await outcome(client, current, planned, state.pending || (!statusUnknown && state.active) ? 'skipped' : 'missed');
        planned = next;
        next = nextFlowCron(current.cron, current.timezone, planned);
      }
      const startBefore = new Date(Math.min(+next, +planned + current.catchup_ms)).toISOString();
      if (state.pending) await outcome(client, current, planned, 'skipped');
      else if (statusUnknown) {
        if (+new Date(startBefore) > now()) return;
        await outcome(client, current, planned, 'missed');
      } else if (state.active) await outcome(client, current, planned, 'skipped');
      else if (+new Date(startBefore) <= now()) await outcome(client, current, planned, 'missed');
      else if (preparationError) {
        if (!preparationError.statusCode || preparationError.statusCode >= 500 || preparationError.statusCode === 429) return;
        await outcome(client, current, planned, preparationError.code ?? 'START_REFUSED');
      } else if (!prepared) {
        // Another runner may have settled the snapshot during admission.
        return;
      } else {
        const key = `cron:${current.tenant_id}:${current.workspace_id}:${current.trigger_id}:${planned.toISOString()}`;
        prepared.body.idempotencyKey = key;
        prepared.body.startBefore = startBefore;
        await client.query(`UPDATE flow_schedule_state SET pending=$4,preparation_retry_at=NULL WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3`,
          [...scope(row), { key, planned, startBefore, triggerId: current.trigger_id, version: current.version, prepared }]);
      }
      await client.query(`UPDATE flow_schedules SET next_run_at=$5 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4`, [...scope(row), row.trigger_id, next]);
    });
  }
  let running = false;
  let reconcileAt = 0;
  const reconciliationErrors = new Map();
  async function tick() {
    if (running) return;
    running = true;
    try {
      const unknown = new Set();
      // The service metadata pool owns cross-tenant discovery; all mutations are explicitly scoped.
      for (const row of (await pool.query('SELECT * FROM flow_schedule_state WHERE pending IS NOT NULL')).rows) {
        try { await settle(row); } catch (error) { unknown.add(JSON.stringify(scope(row))); logger.error?.('[flow-schedules] settlement failed', error.code); }
      }
      // Settlement may have recovered an already completed run. Read its new state before overlap.
      for (const row of (await pool.query('SELECT * FROM flow_schedule_state WHERE active IS NOT NULL')).rows) {
        try { await reconcileActive(row); } catch (error) { unknown.add(JSON.stringify(scope(row))); logger.error?.('[flow-schedules] reconciliation failed', error.code); }
      }
      for (const row of (await pool.query('SELECT * FROM flow_schedules WHERE NOT paused AND next_run_at <= $1 ORDER BY next_run_at', [new Date(now())])).rows) {
        try { await due(row, unknown.has(JSON.stringify(scope(row)))); } catch (error) { logger.error?.('[flow-schedules] preparation failed', error.code); }
      }
      for (const row of (await pool.query('SELECT * FROM flow_schedule_state WHERE pending IS NOT NULL')).rows) {
        try { await settle(row); } catch (error) { logger.error?.('[flow-schedules] settlement failed', error.code); }
      }
      if (now() >= reconcileAt) {
        reconcileAt = now() + 3600000;
        try { await cleanup(); await reconcilePublished(); } catch (error) { logger.error?.('[flow-schedules] discovery failed', error.code); }
      }
    } finally { running = false; }
  }
  async function trigger(row, callerIdentity) {
    const planned = new Date(now()), startBefore = new Date(now() + row.catchup_ms).toISOString();
    let persistedPending;
    try {
      const prepared = await prepare({ identity: callerIdentity ?? identity(row), flowId: row.flow_id, version: row.version, triggerType: 'cron' });
      const key = `cron:manual:${randomUUID()}`;
      prepared.body.idempotencyKey = key;
      prepared.body.startBefore = startBefore;
      const pending = persistedPending = { key, planned, startBefore, triggerId: row.trigger_id, version: row.version, prepared, manual: true };
      await transaction(row, async (client, flow, state) => {
        if (!flow || flow.published_version !== row.version) throw clientError('Schedule not found', 404, 'SCHEDULE_NOT_FOUND');
        if (state.pending || state.active) throw clientError('A scheduled start or run is active', 409, 'SCHEDULE_RUN_ACTIVE');
        await client.query('UPDATE flow_schedule_state SET pending=$4,preparation_retry_at=NULL WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [...scope(row), pending]);
      });
    } catch (error) {
      recordFlowStartRejected('cron', flowStartRejectionReason(error));
      throw error;
    }
    const result = await settle({ ...row, pending: persistedPending });
    if (result && result !== 'started') throw clientError('Scheduled start refused', result === 'missed' ? 409 : 422, result);
  }
  async function cleanup() {
    // Bound each hourly sweep and preserve the latest run exposed by schedule routes.
    await pool.query(`DELETE FROM flow_schedule_occurrences WHERE ctid IN (
      SELECT o.ctid FROM flow_schedule_occurrences o
      WHERE (o.planned_at < $1 OR NOT EXISTS (
        SELECT 1 FROM flow_definitions d WHERE d.tenant_id=o.tenant_id AND d.workspace_id=o.workspace_id AND d.flow_id=o.flow_id))
      AND (EXISTS (SELECT 1 FROM flow_definitions d WHERE d.tenant_id=o.tenant_id AND d.workspace_id=o.workspace_id AND d.flow_id=o.flow_id)
        OR NOT EXISTS (SELECT 1 FROM flow_schedule_state s WHERE s.tenant_id=o.tenant_id AND s.workspace_id=o.workspace_id AND s.flow_id=o.flow_id AND (s.pending IS NOT NULL OR s.active IS NOT NULL)))
      AND (NOT EXISTS (SELECT 1 FROM flow_definitions d WHERE d.tenant_id=o.tenant_id AND d.workspace_id=o.workspace_id AND d.flow_id=o.flow_id)
        OR o.run_id IS NULL OR EXISTS (SELECT 1 FROM flow_schedule_occurrences newer WHERE newer.tenant_id=o.tenant_id AND newer.workspace_id=o.workspace_id AND newer.flow_id=o.flow_id AND newer.trigger_id=o.trigger_id AND newer.run_id IS NOT NULL AND newer.planned_at>o.planned_at))
      ORDER BY o.planned_at LIMIT 1000)`, [new Date(now() - 30 * 86400000)]);
    await pool.query(`DELETE FROM flow_schedule_state WHERE ctid IN (
      SELECT s.ctid FROM flow_schedule_state s WHERE s.pending IS NULL AND s.active IS NULL
      AND NOT EXISTS (SELECT 1 FROM flow_definitions d WHERE d.tenant_id=s.tenant_id AND d.workspace_id=s.workspace_id AND d.flow_id=s.flow_id)
      LIMIT 1000)`);
  }
  async function reconcilePublished() {
    reconcileAt = now() + 3600000;
    for (const row of (await pool.query(`SELECT d.tenant_id,d.workspace_id,d.flow_id FROM flow_definitions d JOIN flow_versions v ON v.tenant_id=d.tenant_id AND v.workspace_id=d.workspace_id AND v.flow_id=d.flow_id AND v.version=d.published_version WHERE v.definition_json->'triggers' @> '[{"kind":"cron"}]'::jsonb`)).rows) {
      let failedVersion;
      try {
        await transaction(row, async (client, flow) => {
          if (!flow) return;
          failedVersion = flow.published_version;
          const version = (await client.query('SELECT definition_json FROM flow_versions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND version=$4', [...scope(row), flow.published_version])).rows[0];
          if (version) await syncNativeSchedules(client, { ...identity(row), flowId: row.flow_id }, flow.published_version, version.definition_json?.triggers, now());
        });
        reconciliationErrors.delete(JSON.stringify(scope(row)));
      } catch (error) {
        reconciliationErrors.set(JSON.stringify(scope(row)), { code: error.code, message: error.message });
        logger.error?.('[flow-schedules] published flow reconciliation failed', ...scope(row), error.message);
        if (error.code === 'FLOW_VALIDATION_FAILED') {
          // Older executors may have installed unsupported legacy options as skip.
          // Keep pending/active state for recovery, but stop dispatching these schedules.
          try { await transaction(row, (client, flow) => flow?.published_version === failedVersion ? client.query('DELETE FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', scope(row)) : undefined); }
          catch (cleanupError) { logger.error?.('[flow-schedules] invalid schedule cleanup failed', ...scope(row), cleanupError.code); }
        }
      }
    }
  }
  return { tick, transaction, trigger, reconcilePublished, reconciliationErrors };
}

export function createNativeScheduleGateway({ pool, runner, now = Date.now }) {
  const scopeFor = scheduleId => {
    const [tenantId, workspaceId, ...flow] = scheduleId.split(':');
    return { tenantId, workspaceId, flowId: flow.join(':') };
  };
  const values = s => [s.tenantId, s.workspaceId, s.flowId];
  function describe(rows) {
    if (!rows.length) return null;
    const first = rows[0], times = [];
    for (const row of rows) {
      let time = +row.next_run_at <= now() ? nextFlowCron(row.cron, row.timezone, now()) : row.next_run_at;
      for (let i = 0; i < 5; i++) { times.push(time); time = nextFlowCron(row.cron, row.timezone, time); }
    }
    const last = rows.filter(row => row.last_planned_at).sort((a, b) => +b.last_planned_at - +a.last_planned_at)[0];
    const starts = rows.map(row => {
      let at = row.next_run_at;
      const nextActionTimes = [];
      for (let i = 0; i < 5 && !row.paused; i++) {
        if (+at <= now()) at = nextFlowCron(row.cron, row.timezone, now());
        nextActionTimes.push(new Date(at).toISOString());
        at = nextFlowCron(row.cron, row.timezone, at);
      }
      return { triggerId: row.trigger_id, paused: row.paused, nextActionTimes, lastExecutionId: row.latest_execution_id ?? null };
    });
    return { starts, scheduleId: scheduleIdFor(first.tenant_id, first.workspace_id, first.flow_id),
      state: { paused: rows.every(row => row.paused) }, spec: { cronExpressions: rows.map(row => row.cron) },
      info: { nextActionTimes: times.sort((a, b) => +a - +b).slice(0, 5) },
      lastResult: last?.last_result ?? null, lastRunId: first.latest_run_id ?? last?.last_run_id ?? null,
      lastPlannedAt: last?.last_planned_at?.toISOString() ?? null };
  }
  async function rowsFor(scope) {
    return (await pool.query(`SELECT s.*, (SELECT r.execution_id FROM flow_schedule_occurrences o
        JOIN flow_native_runs r ON r.run_id=o.run_id AND r.tenant_id=o.tenant_id AND r.workspace_id=o.workspace_id
        WHERE o.tenant_id=s.tenant_id AND o.workspace_id=s.workspace_id AND o.flow_id=s.flow_id AND o.trigger_id=s.trigger_id
        ORDER BY o.planned_at DESC LIMIT 1) AS latest_execution_id, (SELECT o.run_id FROM flow_schedule_occurrences o
        WHERE o.tenant_id=s.tenant_id AND o.workspace_id=s.workspace_id AND o.flow_id=s.flow_id AND o.run_id IS NOT NULL
        ORDER BY o.planned_at DESC LIMIT 1) AS latest_run_id
      FROM flow_schedules s JOIN flow_definitions d USING (tenant_id,workspace_id,flow_id)
      WHERE s.tenant_id=$1 AND s.workspace_id=$2 AND s.flow_id=$3 AND s.version=d.published_version ORDER BY trigger_id`, values(scope))).rows;
  }
  async function pause(scheduleId, paused) {
    const scope = scopeFor(scheduleId), rows = await rowsFor(scope);
    if (!rows.length) return null;
    await runner.transaction(rows[0], async (client) => {
      await client.query('INSERT INTO flow_trigger_pause_state (tenant_id,workspace_id,flow_id,paused) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,workspace_id,flow_id) DO UPDATE SET paused=EXCLUDED.paused', [...values(scope), paused]);
      const current = (await client.query('SELECT * FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', values(scope))).rows;
      if (paused && current.some(row => !row.paused)) await client.query("UPDATE flow_schedule_state SET pending=jsonb_set(pending,'{suspended}','true'::jsonb) WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND pending IS NOT NULL", values(scope));
      for (const row of current) {
        if (row.paused === paused) continue;
        await client.query(`UPDATE flow_schedules SET paused=$5,next_run_at=$6 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 AND trigger_id=$4`,
        [...values(scope), row.trigger_id, paused, paused ? row.next_run_at : nextFlowCron(row.cron, row.timezone, now())]);
      }
    });
    return describe(await rowsFor(scope));
  }
  return {
    native: true,
    async listSchedulesByPrefix({ prefix }) {
      const [tenantId, workspaceId] = prefix.split(':');
      const rows = (await pool.query(`SELECT s.*, (SELECT r.execution_id FROM flow_schedule_occurrences o
        JOIN flow_native_runs r ON r.run_id=o.run_id AND r.tenant_id=o.tenant_id AND r.workspace_id=o.workspace_id
        WHERE o.tenant_id=s.tenant_id AND o.workspace_id=s.workspace_id AND o.flow_id=s.flow_id AND o.trigger_id=s.trigger_id
        ORDER BY o.planned_at DESC LIMIT 1) AS latest_execution_id, (SELECT o.run_id FROM flow_schedule_occurrences o
        WHERE o.tenant_id=s.tenant_id AND o.workspace_id=s.workspace_id AND o.flow_id=s.flow_id AND o.run_id IS NOT NULL
        ORDER BY o.planned_at DESC LIMIT 1) AS latest_run_id
      FROM flow_schedules s JOIN flow_definitions d USING (tenant_id,workspace_id,flow_id)
        WHERE s.tenant_id=$1 AND s.workspace_id=$2 AND s.version=d.published_version ORDER BY flow_id,trigger_id`, [tenantId, workspaceId])).rows;
      const groups = new Map();
      for (const row of rows) { const group = groups.get(row.flow_id) ?? []; group.push(row); groups.set(row.flow_id, group); }
      return [...groups.values()].map(describe);
    },
    async describeSchedule({ scheduleId }) { return describe(await rowsFor(scopeFor(scheduleId))); },
    pauseSchedule: ({ scheduleId }) => pause(scheduleId, true),
    unpauseSchedule: ({ scheduleId }) => pause(scheduleId, false),
    async triggerSchedule({ scheduleId, identity }) {
      const scope = scopeFor(scheduleId), rows = await rowsFor(scope);
      if (!rows.length) return false;
      await runner.trigger(rows[0], identity);
      return true;
    },
  };
}
