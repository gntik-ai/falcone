// Flow control-plane executor (change: add-flows-control-plane-api / #361).
//
// The SINGLE component in the control-plane process that holds a Temporal client and the
// ONLY place a Temporal workflow is started / described / signalled / cancelled / listed.
// Mirrors how mongo-data-executor.mjs owns the Mongo connection and events-executor.mjs owns
// the Kafka producer: main.mjs constructs it (behind the TEMPORAL_ADDRESS env guard) and
// threads it through createControlPlaneServer -> buildRoutes. When TEMPORAL_ADDRESS is unset
// the executor is `undefined` and no flows routes are registered (the rest of the
// control-plane runs unchanged).
//
// Tenant isolation is structural: every Temporal workflow ID is generated server-side (clients
// NEVER supply it) and leads with `{tenantId}:{workspaceId}:`. There are two shapes:
//   - manual / trigger-override runs: `{tenantId}:{workspaceId}:{flowId}:{runUuid}` (buildWorkflowId)
//   - schedule-fired (cron) runs:     `{tenantId}:{workspaceId}:{flowId}-workflow-{ISO8601}`
//     (Temporal auto-names a scheduled run `{scheduleId}-workflow-{ISO}`; our scheduleId is
//     `{tenantId}:{workspaceId}:{flowId}` — see flow-trigger-registry). parseWorkflowId handles
//     BOTH (the ISO timestamp's colons require marker-based, not split-based, parsing — #681).
// Before any Temporal command targeting an existing run, the executor verifies the workflow-ID
// prefix matches the caller's `{identity.tenantId}:` — a foreign prefix is treated as not-found
// (404) or forbidden (403) without touching Temporal. The visibility list query always injects
// `tenantId='<identity.tenantId>'` as a non-overridable filter.
//
// Definitions/versions live in Postgres (createFlowStore with a pool) with RLS, or in an
// in-memory Map fallback (no pool) for the no-database black-box mode — the same backend
// split api-keys.mjs / embedding-executor.mjs use.

import { ensurePublicHookSchema, syncPublicHooks, assertHookSecretKey } from './public-flow-hooks.mjs';
import { isDeepStrictEqual } from 'node:util';
import { nextFlowCron } from '../../../../packages/internal-contracts/src/flow-cron.mjs';
import { randomUUID } from 'node:crypto';
import { validateEventTrigger } from './flow-event-delivery.mjs';
import { createExecutionCredentialStore, newExecutionCredential, originalCredentialRun, matchesCredentialAttempt } from '../../../../packages/internal-contracts/src/flow-execution-credentials.mjs';
import { parse as parseYaml } from 'yaml';
import {
  validateFlowDefinition,
  validateApprovalExtensions,
  FLOW_VALIDATION_ERROR_CODES,
} from '../../../../packages/internal-contracts/src/flow-definition-validator.mjs';
import {
  validateFlowDefinitionSchema,
} from '../../../../packages/internal-contracts/src/flow-definition-schema-validator.mjs';
import { clientError } from './errors.mjs';
import { matchApprover, validateDefinitionApprovers } from './approval-policy.mjs';
import { pinNativeSubFlows, publishedFlowUsers, subFlowReferences } from './native-flow-references.mjs';
import { assertNativeStartable, assertNativeStepsAvailable, NATIVE_TASK_TYPES } from './native-flow-definition.mjs';
// Shared write-capable admin role set + deny predicate (#760). Single source of truth shared with
// server.mjs's API-key management gate (KEY_MGMT_ADMIN_ROLES) so the two role checks cannot drift.
// auth-roles.mjs imports nothing from the runtime → no import cycle.
import { hasWriteCapableRole } from './auth-roles.mjs';
import {
  mintExecutionToken,
  DEFAULT_MAX_RUN_DURATION_MS,
} from './execution-token.mjs';
import {
  buildFlowAuditEvent,
  FLOW_AUDIT_EVENT_TYPES,
} from '../../../../packages/audit/src/flow-lifecycle-events.mjs';
import { buildTaskTypeCatalog } from './flow-task-types.mjs';
import { withFlowAuditTransaction } from './flow-audit-relay.mjs';
// scheduleIdFor is a pure id builder (no Temporal dependency) — the registry exports it as the
// single source of the `{tenantId}:{workspaceId}:{flowId}` schedule-id convention. The registry
// does NOT statically import this executor (its consumer callback is injected at runtime), so this
// import introduces no cycle.
import { ensureNativeScheduleSchema, syncNativeSchedules, scheduleIdFor, createTriggerStore, triggerIdFor } from './flow-trigger-registry.mjs';

// Temporal workflow type + signal name registered by the interpreter worker
// (apps/workflow-worker). The worker's approval signal is `flowApproval` (one channel; the
// payload carries the approving actor + an optional target node id). The public DSL exposes
// "human-approval" as the conventional signal-name path segment for approval nodes; it maps to
// the single `flowApproval` Temporal signal.
const WORKFLOW_TYPE = 'DslInterpreterWorkflow';
const APPROVAL_SIGNAL = 'flowApproval';
const HUMAN_APPROVAL_ALIAS = 'human-approval';

// The flow-DEFINITION write operations — these MUTATE the stored definition/version registry and
// map to the gateway's `structural_admin` privilege domain (#760). They are role-gated (a
// write-capable tenant/workspace role is required) before any store side effect. NOT included:
// the EXECUTION-lifecycle ops (start/cancel/retry/signal a run) and all reads, which are
// `data_access` and out of #760's scope. `validate` is a read-only check (no store mutation) and
// is likewise not a write here. Keep this in sync with the operation names dispatched below and
// the POST/PATCH/DELETE flow-definition routes in server.mjs::buildRoutes.
const DEFINITION_WRITE_OPERATIONS = new Set([
  'create_definition',
  'update_definition',
  'delete_definition',
  'publish_version',
]);

const WORKFLOW_ID_SEPARATOR = ':';

// Recognise Temporal's "a workflow with this id is already running/closed" rejection across SDK
// shapes (WorkflowExecutionAlreadyStartedError / gRPC ALREADY_EXISTS / a fake's marker) so a
// replayed webhook delivery or redelivered Kafka offset is an idempotent no-op (spec: no second
// execution started).
function isWorkflowAlreadyStarted(err) {
  if (!err) return false;
  const name = err.name ?? err.constructor?.name ?? '';
  const code = err.code;
  return (
    name === 'WorkflowExecutionAlreadyStartedError' ||
    err.workflowExecutionAlreadyStarted === true ||
    code === 'WORKFLOW_EXECUTION_ALREADY_STARTED' ||
    code === 6 || // gRPC ALREADY_EXISTS
    /already.*(started|exists|running)/i.test(String(err.message ?? ''))
  );
}

// ---------------------------------------------------------------------------------------------
// Workflow-ID helpers (design.md D2). The separator is `:`, which UUIDs never contain.
// ---------------------------------------------------------------------------------------------

export function buildWorkflowId(tenantId, workspaceId, flowId, runUuid = randomUUID()) {
  return [tenantId, workspaceId, flowId, runUuid].join(WORKFLOW_ID_SEPARATOR);
}

// Literal marker Temporal appends to a SCHEDULE-fired workflow id. A schedule's auto-named run is
// `{scheduleId}-workflow-{ISO8601}` and our scheduleId is `{tenantId}:{workspaceId}:{flowId}`
// (flow-trigger-registry::scheduleIdFor; upsertSchedule sets no explicit workflowId). UUIDs can
// never contain the substring "workflow", so this marker unambiguously identifies a cron-fired id.
const SCHEDULE_WORKFLOW_MARKER = '-workflow-';

// Parse a Temporal workflow id back into { tenantId, workspaceId, flowId, runUuid }. Returns null
// when the shape is wrong (defensive: never throw on a malformed external id).
//
// TWO id shapes must both parse, because the colon separator collides with the colons inside an
// ISO8601 timestamp:
//   1. MANUAL / trigger-override runs (buildWorkflowId): `{tenantId}:{workspaceId}:{flowId}:{runUuid}`
//      — tenantId, workspaceId and runUuid are UUIDs (no colons), so a plain colon split works.
//   2. SCHEDULE-FIRED (cron) runs: Temporal auto-names them `{scheduleId}-workflow-{ISO8601}` where
//      scheduleId = `{tenantId}:{workspaceId}:{flowId}`, e.g.
//      `T:W:F-workflow-2026-06-21T11:06:00Z`. The ISO timestamp's `:`s mean a naive split would
//      mangle the flowId into `F-workflow-2026-06-21T11` and break the OWNER's ownership check
//      (assertOwnedWorkflowId) — surfacing as 404 on get and 403 on cancel/retry of one's OWN run
//      (#681). We therefore take tenantId/workspaceId as the first two colon segments and parse the
//      remainder by the unambiguous `-workflow-` marker rather than by colons.
//
// The return field names are a stable contract: listExecutions / hasActiveExecutions /
// flow-monitoring-executor read `.tenantId`/`.workspaceId`; assertOwnedWorkflowId additionally
// reads `.flowId`. Existing fields are never removed or renamed.
export function parseWorkflowId(workflowId) {
  if (typeof workflowId !== 'string') return null;
  const parts = workflowId.split(WORKFLOW_ID_SEPARATOR);
  // Need at least tenantId + workspaceId + a non-empty remainder (flowId[:runUuid] or
  // flowId-workflow-<ISO8601>). The remainder may itself contain colons (the ISO timestamp).
  if (parts.length < 3) return null;
  const tenantId = parts[0];
  const workspaceId = parts[1];
  const remainder = parts.slice(2).join(WORKFLOW_ID_SEPARATOR);
  if (!tenantId || !workspaceId || !remainder) return null;

  // Shape 2: schedule-fired. The `-workflow-` marker can never appear inside a UUID flowId, so its
  // presence unambiguously identifies a cron-fired id and its first occurrence cleanly separates
  // the flowId from Temporal's `workflow-{ISO8601}` segment.
  const markerIdx = remainder.indexOf(SCHEDULE_WORKFLOW_MARKER);
  if (markerIdx !== -1) {
    // A marker at index 0 means an empty flowId — reject rather than fall through to the manual
    // parse (which would otherwise mistake `-workflow-...` for a `{flowId}:{runUuid}` pair).
    if (markerIdx === 0) return null;
    const flowId = remainder.slice(0, markerIdx);
    // runUuid is the `workflow-{ISO8601}` segment (drop only the leading hyphen of the marker).
    const runUuid = remainder.slice(markerIdx + 1);
    if (!flowId || !runUuid) return null;
    return { tenantId, workspaceId, flowId, runUuid };
  }

  // Shape 1: manual / override — `{flowId}:{runUuid}`. flowId is up to the first colon; runUuid is
  // the rest (a UUID, but join defensively in case a future runUuid form carries colons).
  const sepIdx = remainder.indexOf(WORKFLOW_ID_SEPARATOR);
  if (sepIdx <= 0) return null; // no runUuid, or empty flowId
  const flowId = remainder.slice(0, sepIdx);
  const runUuid = remainder.slice(sepIdx + 1);
  if (!flowId || !runUuid) return null;
  return { tenantId, workspaceId, flowId, runUuid };
}

// Strip every `tenantId`/`workspaceId` clause from a client-supplied Temporal visibility query so
// it can never override or broaden the server-injected tenant boundary (spec D2). Matches
// `tenantId = '...'`, `tenantId='...'`, `tenantId IN (...)`, with optional AND/OR connectives, and
// removes them; the remaining (tenant-agnostic) predicates are returned to be AND-joined with the
// authoritative server clause. Returns '' when nothing safe survives. Fail-closed: a query that is
// ENTIRELY tenant-scoping clauses collapses to '' (no broadening possible).
export function sanitizeClientQuery(clientQuery) {
  if (typeof clientQuery !== 'string' || clientQuery.trim() === '') return '';
  // Drop any clause referencing tenantId or workspaceId (the protected attributes), together with
  // a trailing/leading boolean connective so we don't leave dangling AND/OR.
  const TENANT_CLAUSE = /\b(?:tenantId|workspaceId)\b\s*(?:=|!=|IN)\s*(?:\([^)]*\)|'[^']*'|"[^"]*"|[^\s)]+)/gi;
  let residue = clientQuery
    .replace(new RegExp(`(?:\\bAND\\b|\\bOR\\b)?\\s*${TENANT_CLAUSE.source}`, 'gi'), ' ')
    .replace(/\b(AND|OR)\b\s*$/i, ' ')
    .replace(/^\s*\b(AND|OR)\b/i, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // If after stripping there is still a tenantId/workspaceId reference (e.g. nested), discard the
  // whole residue rather than risk a leak.
  if (/\b(tenantId|workspaceId)\b/i.test(residue)) return '';
  return residue;
}

// Normalise a raw Temporal execution status to the title-case visibility form used by
// workflow.list() and the public API. The SDK's handle.describe() returns the protobuf ENUM
// name (e.g. 'COMPLETED', 'RUNNING') while workflow.list() returns the shorter visibility form
// (e.g. 'Completed', 'Running'). We normalise everything to the title-case form so the web
// console's isTerminalExecution() set and the listExecutions status values stay consistent.
const TEMPORAL_STATUS_TITLE_CASE = {
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Canceled',
  cancelled: 'Cancelled',
  terminated: 'Terminated',
  timedout: 'TimedOut',
  timed_out: 'TimedOut',
  continuedasnew: 'ContinuedAsNew',
  continued_as_new: 'ContinuedAsNew',
  running: 'Running',
};
function normaliseTemporalStatus(rawStatus) {
  if (rawStatus == null) return null;
  const key = String(rawStatus)
    .replace(/^WORKFLOW_EXECUTION_STATUS_/i, '')
    .replace(/[\s_-]/g, '')
    .toLowerCase();
  return TEMPORAL_STATUS_TITLE_CASE[key] ?? rawStatus;
}

// Verify an externally-supplied executionId (== workflowId) belongs to the caller. On any
// mismatch we DO NOT reveal whether the run exists for another tenant. `notFoundCode` controls
// whether a foreign/owned-mismatch surfaces as 404 (read paths: get/detail) or 403 (mutating
// run paths: cancel/retry/signal) per the spec scenarios.
function assertOwnedWorkflowId(workflowId, identity, { workspaceId, flowId, forbid = false } = {}) {
  const parsed = parseWorkflowId(workflowId);
  const owned =
    parsed &&
    parsed.tenantId === identity.tenantId &&
    (workspaceId === undefined || parsed.workspaceId === workspaceId) &&
    (flowId === undefined || parsed.flowId === flowId);
  if (!owned) {
    if (forbid) {
      throw clientError('Forbidden', 403, 'CROSS_TENANT_FORBIDDEN');
    }
    throw clientError('Execution not found', 404, 'EXECUTION_NOT_FOUND');
  }
  return parsed;
}

// ---------------------------------------------------------------------------------------------
// Definition / version store. With a `pool` it is Postgres-backed (RLS-enforced under
// falcone_app); with no pool it is an in-memory Map (single-process / black-box fallback).
// Tenant + workspace are ALWAYS taken from the verified identity, never from a request body.
// ---------------------------------------------------------------------------------------------

export function createFlowStore({ pool } = {}) {
  const store = pool ? createPostgresFlowStore(pool) : createInMemoryFlowStore();
  store.executionCredentials = createExecutionCredentialStore({ pool });
  store.eventTriggers = createTriggerStore({ pool });
  const ensureSchema = store.ensureSchema.bind(store);
  store.ensureSchema = async () => {
    await ensureSchema();
    await store.executionCredentials.ensureSchema();
    await store.eventTriggers.ensureSchema();
  };
  return store;
}

function defRowToResource(row) {
  if (!row) return null;
  return {
    flowId: row.flow_id,
    name: row.name,
    status: row.status,
    ...(Object.hasOwn(row, 'published_version') ? { publishedVersion: row.published_version == null ? null : Number(row.published_version) } : {}),
    dslApiVersion: row.dsl_api_version,
    definitionYaml: row.definition_yaml ?? null,
    definition: row.definition_json ?? {},
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function versionRowToResource(row, { includeDefinition = false } = {}) {
  if (!row) return null;
  const base = {
    flowId: row.flow_id,
    version: Number(row.version),
    dslApiVersion: row.dsl_api_version,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  };
  if (includeDefinition) {
    base.definitionYaml = row.definition_yaml ?? null;
    base.definition = row.definition_json ?? {};
  }
  return base;
}

function createInMemoryFlowStore() {
  // key: `${tenantId}${workspaceId}${flowId}`
  const defs = new Map();
  const versions = new Map(); // same key -> array of version records (1-based)
  const key = (t, w, f) => `${t}${w}${f}`;

  return {
    async ensureSchema() { /* no-op */ },

    async createDefinition({ tenantId, workspaceId, flowId, name, definitionYaml, definition, dslApiVersion, createdBy }) {
      const k = key(tenantId, workspaceId, flowId);
      if (defs.has(k)) throw clientError('Flow already exists', 409, 'FLOW_EXISTS');
      const now = new Date().toISOString();
      const row = {
        flow_id: flowId, tenant_id: tenantId, workspace_id: workspaceId, name,
        definition_yaml: definitionYaml ?? null, definition_json: definition ?? {},
        dsl_api_version: dslApiVersion ?? 'v1.0', status: 'draft',
        created_by: createdBy ?? null, created_at: now, updated_at: now,
      };
      defs.set(k, row);
      return defRowToResource(row);
    },

    async listDefinitions({ tenantId, workspaceId }) {
      const out = [];
      for (const row of defs.values()) {
        if (row.tenant_id === tenantId && row.workspace_id === workspaceId) out.push({ ...defRowToResource(row), publishedVersion: (versions.get(key(tenantId, workspaceId, row.flow_id)) ?? []).at(-1)?.version ?? null });
      }
      return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    },

    async getDefinition({ tenantId, workspaceId, flowId }) {
      const row = defs.get(key(tenantId, workspaceId, flowId));
      return row ? { ...defRowToResource(row), publishedVersion: (versions.get(key(tenantId, workspaceId, flowId)) ?? []).at(-1)?.version ?? null } : null;
    },

    async updateDefinition({ tenantId, workspaceId, flowId, changes }) {
      const k = key(tenantId, workspaceId, flowId);
      const row = defs.get(k);
      if (!row) return null;
      if (changes.name !== undefined) row.name = changes.name;
      if (changes.definitionYaml !== undefined) row.definition_yaml = changes.definitionYaml;
      if (changes.definition !== undefined) row.definition_json = changes.definition;
      if (changes.dslApiVersion !== undefined) row.dsl_api_version = changes.dslApiVersion;
      row.updated_at = new Date().toISOString();
      return defRowToResource(row);
    },

    async deleteDefinition({ tenantId, workspaceId, flowId }) {
      const k = key(tenantId, workspaceId, flowId);
      const had = defs.delete(k);
      return { removed: had };
    },

    async insertVersion({ tenantId, workspaceId, flowId, definitionYaml, definition, dslApiVersion, createdBy }) {
      const k = key(tenantId, workspaceId, flowId);
      const list = versions.get(k) ?? [];
      const version = list.length + 1;
      const row = {
        flow_id: flowId, tenant_id: tenantId, workspace_id: workspaceId, version,
        definition_yaml: definitionYaml ?? null, definition_json: definition ?? {},
        dsl_api_version: dslApiVersion ?? 'v1.0', created_by: createdBy ?? null,
        created_at: new Date().toISOString(),
      };
      list.push(row);
      versions.set(k, list);
      return versionRowToResource(row);
    },

    async publishedFlowUsers({ tenantId, workspaceId, flowId }) {
      const users = [];
      for (const flow of await this.listDefinitions({ tenantId, workspaceId })) {
        if (flow.flowId === flowId) continue;
        const matching = (versions.get(key(tenantId, workspaceId, flow.flowId)) ?? [])
          .filter(row => subFlowReferences(row.definition_json).some(step => step.flowId === flowId));
        if (matching.length) users.push({ flowId: flow.flowId, name: flow.name, version: Math.max(...matching.map(row => row.version)) });
      }
      return users;
    },

    async listVersions({ tenantId, workspaceId, flowId }) {
      const list = versions.get(key(tenantId, workspaceId, flowId)) ?? [];
      return list.map((row) => versionRowToResource(row)).sort((a, b) => a.version - b.version);
    },

    async getVersion({ tenantId, workspaceId, flowId, version, includeDefinition }) {
      const list = versions.get(key(tenantId, workspaceId, flowId)) ?? [];
      const row = list.find((r) => Number(r.version) === Number(version));
      return versionRowToResource(row, { includeDefinition });
    },

    async getLatestVersion({ tenantId, workspaceId, flowId, includeDefinition }) {
      const list = versions.get(key(tenantId, workspaceId, flowId)) ?? [];
      const row = list[list.length - 1];
      return versionRowToResource(row, { includeDefinition });
    },
  };
}

function createPostgresFlowStore(pool) {
  return {
    pool,
    async lockReferences(identity) {
      await pool.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['flow-references', identity.tenantId, identity.workspaceId])]);
    },
    async lockReferenceRows({ tenantId, workspaceId }, flowIds) {
      await pool.query(`SELECT flow_id FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2
        AND flow_id = ANY($3::text[]) ORDER BY flow_id FOR UPDATE`, [tenantId, workspaceId, [...new Set(flowIds)]]);
    },
    async publishedFlowUsers({ tenantId, workspaceId, flowId }) {
      const result = await pool.query(`SELECT d.flow_id AS "flowId", d.name, max(v.version) AS version
        FROM flow_versions v JOIN flow_definitions d
          ON d.tenant_id=v.tenant_id AND d.workspace_id=v.workspace_id AND d.flow_id=v.flow_id
        WHERE v.tenant_id=$1 AND v.workspace_id=$2 AND d.flow_id <> $3 AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(v.definition_json->'nodes') node
          WHERE (node->>'type'='sub-flow' AND node->>'flowId'=$3)
             OR (node->>'type'='map' AND node->'body'->>'type'='sub-flow' AND node->'body'->>'flowId'=$3)
        ) GROUP BY d.flow_id, d.name ORDER BY d.flow_id`, [tenantId, workspaceId, flowId]);
      return result.rows;
    },
    // The callback uses this transaction's client for the mutation and outbox insert.
    async withMutationAudit(mutate, eventForResult) {
      return withFlowAuditTransaction(pool, mutate, eventForResult, createPostgresFlowStore);
    },
    async ensureSchema() {
      // The .sql migrations (charts/in-falcone/bootstrap/migrations/20260612-003,-004) own the
      // authoritative schema + RLS. ensureSchema mirrors api-keys.mjs so a standalone metadata
      // pool boots without the Helm migration job (tables only; RLS is applied by the migration).
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_definitions (
        tenant_id text NOT NULL,
        workspace_id text NOT NULL,
        flow_id text NOT NULL,
        name text NOT NULL,
        definition_yaml text,
        definition_json jsonb NOT NULL DEFAULT '{}'::jsonb,
        dsl_api_version text NOT NULL DEFAULT 'v1.0',
        status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','archived')),
        created_by text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (flow_id),
        UNIQUE (tenant_id, workspace_id, flow_id)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS flow_versions (
        tenant_id text NOT NULL,
        workspace_id text NOT NULL,
        flow_id text NOT NULL,
        version integer NOT NULL,
        definition_yaml text,
        definition_json jsonb NOT NULL,
        dsl_api_version text NOT NULL DEFAULT 'v1.0',
        created_by text,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (flow_id, version)
      )`);
      await pool.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='flow_definitions'::regclass AND attname='published_version' AND NOT attisdropped) THEN
          ALTER TABLE flow_definitions ADD COLUMN IF NOT EXISTS published_version integer;
          UPDATE flow_definitions d SET published_version=(SELECT MAX(v.version) FROM flow_versions v
            WHERE v.tenant_id=d.tenant_id AND v.workspace_id=d.workspace_id AND v.flow_id=d.flow_id);
        END IF;
      END $$`);
      const auditSchema = await pool.connect();
      try {
        await auditSchema.query('BEGIN');
        await auditSchema.query(`CREATE TABLE IF NOT EXISTS flow_audit_outbox (
        event_id uuid PRIMARY KEY,
        event_payload jsonb NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz,
        failed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
        // Create + revoke are atomic so a newly created table is never briefly exposed.
        // Older installations may also have inherited grants; revoke on every boot.
        await auditSchema.query('REVOKE ALL PRIVILEGES ON TABLE flow_audit_outbox FROM PUBLIC');
        await auditSchema.query(`DO $$
        DECLARE data_role text;
        BEGIN
          FOREACH data_role IN ARRAY ARRAY['falcone_service', 'falcone_anon'] LOOP
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = data_role) THEN
              EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE flow_audit_outbox FROM %I', data_role);
            END IF;
          END LOOP;
        END $$`);
        await auditSchema.query(`CREATE INDEX IF NOT EXISTS flow_audit_outbox_due_idx
        ON flow_audit_outbox (next_attempt_at) WHERE delivered_at IS NULL AND failed_at IS NULL`);
        await auditSchema.query(`CREATE INDEX IF NOT EXISTS flow_audit_outbox_failed_idx
        ON flow_audit_outbox (failed_at) WHERE failed_at IS NOT NULL`);
        await auditSchema.query(`CREATE INDEX IF NOT EXISTS flow_audit_outbox_delivered_idx
        ON flow_audit_outbox (delivered_at) WHERE delivered_at IS NOT NULL`);
        await auditSchema.query('COMMIT');
      } catch (error) {
        await auditSchema.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        auditSchema.release();
      }
      await ensureNativeScheduleSchema(pool);
      await ensurePublicHookSchema(pool);
    },

    async createDefinition({ tenantId, workspaceId, flowId, name, definitionYaml, definition, dslApiVersion, createdBy }) {
      try {
        const res = await pool.query(
          `INSERT INTO flow_definitions
             (tenant_id, workspace_id, flow_id, name, definition_yaml, definition_json, dsl_api_version, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING *`,
          [tenantId, workspaceId, flowId, name, definitionYaml ?? null, definition ?? {}, dslApiVersion ?? 'v1.0', createdBy ?? null],
        );
        return defRowToResource(res.rows[0]);
      } catch (err) {
        if (err?.code === '23505') throw clientError('Flow already exists', 409, 'FLOW_EXISTS');
        throw err;
      }
    },

    async listDefinitions({ tenantId, workspaceId }) {
      const res = await pool.query(
        `SELECT d.*, (SELECT MAX(v.version) FROM flow_versions v
          WHERE v.tenant_id = d.tenant_id AND v.workspace_id = d.workspace_id AND v.flow_id = d.flow_id) AS published_version
          FROM flow_definitions d WHERE tenant_id = $1 AND workspace_id = $2 ORDER BY created_at ASC`,
        [tenantId, workspaceId],
      );
      return res.rows.map(defRowToResource);
    },

    async getDefinition({ tenantId, workspaceId, flowId }) {
      const res = await pool.query(
        `SELECT d.*, (SELECT MAX(v.version) FROM flow_versions v
          WHERE v.tenant_id = d.tenant_id AND v.workspace_id = d.workspace_id AND v.flow_id = d.flow_id) AS published_version
          FROM flow_definitions d WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3`,
        [tenantId, workspaceId, flowId],
      );
      return defRowToResource(res.rows[0]);
    },

    async updateDefinition({ tenantId, workspaceId, flowId, changes }) {
      const res = await pool.query(
        `UPDATE flow_definitions SET
            name = COALESCE($4, name),
            definition_yaml = COALESCE($5, definition_yaml),
            definition_json = COALESCE($6, definition_json),
            dsl_api_version = COALESCE($7, dsl_api_version),
            updated_at = now()
          WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3
          RETURNING *`,
        [tenantId, workspaceId, flowId,
         changes.name ?? null, changes.definitionYaml ?? null,
         changes.definition ?? null, changes.dslApiVersion ?? null],
      );
      return defRowToResource(res.rows[0]);
    },

    async deleteDefinition({ tenantId, workspaceId, flowId }) {
      await pool.query('SELECT flow_id FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 FOR UPDATE', [tenantId, workspaceId, flowId]);
      await pool.query('DELETE FROM flow_schedules WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId]);
      await pool.query('DELETE FROM flow_trigger_pause_state WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId]);
      await pool.query('DELETE FROM flow_trigger_registrations WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId]);
      const res = await pool.query(
        `DELETE FROM flow_definitions WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3 RETURNING flow_id`,
        [tenantId, workspaceId, flowId],
      );
      return { removed: res.rowCount > 0 };
    },

    async insertVersion({ tenantId, workspaceId, flowId, definitionYaml, definition, dslApiVersion, createdBy, nativeScheduling = false, scheduleNow, eventStartOffsets = {} }) {
      const locked = await pool.query('SELECT flow_id FROM flow_definitions WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3 FOR UPDATE', [tenantId, workspaceId, flowId]);
      if (nativeScheduling && locked.rowCount === 0) throw clientError('Flow not found', 404, 'FLOW_NOT_FOUND');
      // Monotonic server-assigned version number, scoped to the flow.
      const res = await pool.query(
        `INSERT INTO flow_versions
           (tenant_id, workspace_id, flow_id, version, definition_yaml, definition_json, dsl_api_version, created_by)
         SELECT $1,$2,$3,
                COALESCE((SELECT MAX(version) FROM flow_versions WHERE flow_id = $3), 0) + 1,
                $4,$5,$6,$7
         RETURNING *`,
        [tenantId, workspaceId, flowId, definitionYaml ?? null, definition ?? {}, dslApiVersion ?? 'v1.0', createdBy ?? null],
      );
      await pool.query('UPDATE flow_definitions SET published_version=$4 WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [tenantId, workspaceId, flowId, res.rows[0].version]);
      await syncNativeSchedules(pool, { tenantId, workspaceId, flowId }, res.rows[0].version, nativeScheduling ? definition?.triggers : [], scheduleNow);
      const eventStore = createTriggerStore({ pool });
      const eventIds = [];
      for (const trigger of definition?.triggers ?? []) {
        if (trigger.kind !== 'platform-event') continue;
        const topic = validateEventTrigger(trigger);
        const topicRef = await eventStore.resolveEventTopic({ tenantId, workspaceId, topic });
        if (!topicRef || topicRef.startsWith('__')) throw clientError('Workspace topic not found', 422, 'INVALID_EVENT_TOPIC');
        const triggerId = triggerIdFor(flowId, trigger);
        eventIds.push(triggerId);
        await eventStore.upsertRegistration({ tenantId, workspaceId, flowId, version: res.rows[0].version, triggerId, triggerType: 'platform_event', triggerDef: trigger, topicRef, topicIdentity: await eventStore.resolveEventTopicIdentity({ tenantId, workspaceId, topic }), startOffsets: eventStartOffsets[triggerId] });
      }
      await eventStore.removeObsoleteEvents({ tenantId, workspaceId, flowId, triggerIds: eventIds });
      const webhooks = await syncPublicHooks(pool, { tenantId, workspaceId, flowId }, res.rows[0].version, definition?.triggers);
      return { ...versionRowToResource(res.rows[0]), webhooks };
    },

    async listVersions({ tenantId, workspaceId, flowId }) {
      const res = await pool.query(
        `SELECT tenant_id, workspace_id, flow_id, version, dsl_api_version, created_by, created_at
           FROM flow_versions WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3 ORDER BY version ASC`,
        [tenantId, workspaceId, flowId],
      );
      return res.rows.map((row) => versionRowToResource(row));
    },

    async getVersion({ tenantId, workspaceId, flowId, version, includeDefinition }) {
      const res = await pool.query(
        `SELECT * FROM flow_versions WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3 AND version = $4`,
        [tenantId, workspaceId, flowId, version],
      );
      return versionRowToResource(res.rows[0], { includeDefinition });
    },

    async getLatestVersion({ tenantId, workspaceId, flowId, includeDefinition }) {
      const res = await pool.query(
        `SELECT * FROM flow_versions WHERE tenant_id = $1 AND workspace_id = $2 AND flow_id = $3 ORDER BY version DESC LIMIT 1`,
        [tenantId, workspaceId, flowId],
      );
      return versionRowToResource(res.rows[0], { includeDefinition });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Definition parsing + validation. The validate/publish endpoints reuse the SHARED DSL
// validator (packages/internal-contracts/src/flow-definition-validator.mjs) — never a
// reimplementation — so the FLW-E codes + node-scoped errors are identical everywhere.
// ---------------------------------------------------------------------------------------------

// Resolve the parsed definition object for a stored draft. Prefers the persisted
// definition_json; falls back to parsing definition_yaml when only YAML was supplied.
function resolveParsedDefinition(record) {
  if (record.definition && Object.keys(record.definition).length > 0) return record.definition;
  if (record.definitionYaml) {
    try {
      return parseYaml(record.definitionYaml) ?? {};
    } catch {
      throw clientError('Stored draft YAML is not parseable', 422, 'INVALID_YAML');
    }
  }
  return {};
}

// Run JSON Schema first, then resolve sub-flow references, then run the shared semantic
// validator (FLW-E001..009). The semantic layer assumes a structurally-valid document and
// explicitly skips structural rules (additionalProperties:false, required fields, enums), so a
// definition that violates the schema — e.g. a task node using `params`/`parameters` instead of
// `input` (#625) — must be caught here, not silently dropped and then failed at runtime.
// An injected `resolveSubFlow` takes precedence over the scoped store-backed default.
// FLW-E006 remains optional through `taskTypeCatalog`. Returns
// `{ ok, kind, errors }` where kind is 'schema' (→ 400) or 'semantic' (→ 422) on failure.
async function runValidation(definition, { taskTypeCatalog, resolveSubFlow, store, identity, nativeFlow, flowId }) {
  if (!nativeFlow && (definition?.timeout !== undefined || definition?.onFailure !== undefined)) throw clientError('Run time limits and failure steps require the native workflow engine', 422, 'NATIVE_DEFINITION_REJECTED');
  if (!nativeFlow) { assertNoStepErrorExits(definition); assertNoApprovalExtensions(definition); }
  validateDefinitionApprovers(definition);
  // Before the schema, whose refusal of a step names neither the step nor the field.
  const approvalErrors = validateApprovalExtensions(definition);
  if (approvalErrors.length) return { ok: false, kind: 'semantic', errors: approvalErrors };
  const schema = validateFlowDefinitionSchema(definition);
  if (!schema.ok) return { ok: false, kind: 'schema', errors: schema.errors };
  if (!resolveSubFlow) {
    const key = ({ flowId, flowVersion }) => JSON.stringify([flowId, flowVersion]);
    const references = new Map(definition.nodes.flatMap(node => [node, ...(node.type === 'map' ? [node.body] : [])])
      .filter((node) => node.type === 'sub-flow')
      .map((node) => [key(node), node]));
    const resolved = new Set();
    for (const [refKey, { flowId, flowVersion }] of references) {
      // Native publication can select the current published version when omitted.
      if (nativeFlow && flowVersion === undefined) {
        if (await store.getLatestVersion({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId })) resolved.add(refKey);
        continue;
      }
      // PostgreSQL versions are positive integers; invalid aliases/ranges must never be queried.
      if (!/^[1-9][0-9]*$/.test(flowVersion) || Number(flowVersion) > 2147483647) continue;
      const row = await store.getVersion({
        tenantId: identity.tenantId, workspaceId: identity.workspaceId,
        flowId, version: Number(flowVersion),
      });
      if (row) resolved.add(refKey);
    }
    resolveSubFlow = (ref) => resolved.has(key(ref));
  }
  const semantic = validateFlowDefinition(definition, { taskTypeCatalog, resolveSubFlow, nativeFlow });
  if (!semantic.ok) {
    if (nativeFlow) {
      const steps = definition.nodes.flatMap(node => [node, ...(node.type === 'map' ? [node.body] : [])]);
      for (const error of semantic.errors) {
        const step = steps.find(node => node.id === error.nodeId);
        if (!step || !['FLW-E004', 'NATIVE_LIMIT_UNSUPPORTED'].includes(error.code)) continue;
        const reason = error.code === 'FLW-E004' && step.flowId === flowId
          ? 'Sub-flow references cannot contain the calling flow.' : error.message;
        error.message = `Step "${step.name || step.id}": ${reason}`;
      }
    }
    return { ok: false, kind: 'semantic', errors: semantic.errors };
  }
  return { ok: true, kind: null, errors: [] };
}

// Map a failed runValidation result to the appropriate client error. A structural (JSON Schema)
// violation is a malformed request (400, FLOW_DEFINITION_INVALID); a semantic violation is
// unprocessable (422, FLOW_VALIDATION_FAILED) — preserving the established semantic-error contract.
function validationError({ kind, errors }) {
  const statusCode = kind === 'schema' ? 400 : 422;
  const code = kind === 'schema' ? 'FLOW_DEFINITION_INVALID' : 'FLOW_VALIDATION_FAILED';
  return Object.assign(clientError('Flow definition is invalid', statusCode, code), { errors });
}

// Structural (JSON Schema) check at the WRITE boundary (create / update-of-definition). An empty
// draft (no definition supplied) is allowed and validated later at validate/publish; a SUPPLIED
// definition must satisfy the DSL schema so authors get an actionable 400 before publish rather than
// a misleading activity failure at runtime (#625).
function assertWriteDefinitionSchema(definition) {
  if (!definition || typeof definition !== 'object' || Object.keys(definition).length === 0) return;
  validateDefinitionApprovers(definition);
  const approvalErrors = validateApprovalExtensions(definition);
  if (approvalErrors.length) throw validationError({ kind: 'semantic', errors: approvalErrors });
  const schema = validateFlowDefinitionSchema(definition);
  if (!schema.ok) throw validationError({ kind: 'schema', errors: schema.errors });
}

function assertNoStepErrorExits(definition) {
  const step = Array.isArray(definition?.nodes) && definition.nodes.find(node => node?.onError !== undefined);
  if (step) throw clientError(`Step "${step.id}" sets onError, which requires the native workflow engine.`, 422, 'NATIVE_DEFINITION_REJECTED');
}

// The Temporal interpreter would decide without values and send nothing.
function assertNoApprovalExtensions(definition) {
  const node = Array.isArray(definition?.nodes) && definition.nodes.find(node => node?.type === 'approval' && (node.form !== undefined || node.reminders !== undefined));
  if (node) throw clientError(`Approval step "${node.name || node.id}" sets ${node.form !== undefined ? 'form' : 'reminders'}, which requires the native workflow engine.`, 422, 'NATIVE_DEFINITION_REJECTED');
}

// The Temporal interpreter has no time limit rule: it would ignore `onTimeout` and go on to `next`.
function assertTemporalSupports(definition) {
  assertNoStepErrorExits(definition);
  assertNoApprovalExtensions(definition);
  if (definition?.timeout !== undefined || definition?.onFailure !== undefined) throw clientError('Run time limits and failure steps require the native workflow engine', 422, 'NATIVE_DEFINITION_REJECTED');
  const node = definition?.nodes?.find((entry) => entry?.type === 'approval' && entry.onTimeout !== undefined);
  if (node) {
    throw clientError(`Approval step "${node.id}" sets onTimeout, which only the native workflow engine supports; this run would use the previous engine. Remove onTimeout or run the flow on the native engine.`, 422, 'APPROVAL_ON_TIMEOUT_UNSUPPORTED');
  }
}

// The set of signal names a published version accepts: each approval node id, plus the
// conventional `human-approval` alias. Used to reject unknown signal names with 422 before any
// Temporal call (spec: UNKNOWN_SIGNAL).
function signalAllowlist(definition) {
  const names = new Set([HUMAN_APPROVAL_ALIAS]);
  for (const node of definition?.nodes ?? []) {
    if (node?.type === 'approval' && typeof node.id === 'string') names.add(node.id);
  }
  return names;
}

// ---------------------------------------------------------------------------------------------
// Temporal client wrapper — lazy connect (design.md risk: Temporal unavailability at startup).
// The @temporalio/client import is dynamic so the control-plane process loads without the
// package present; route handlers surface 503 TEMPORAL_UNAVAILABLE while disconnected. A
// `temporalClient` may be injected directly (tests) to bypass the real connection.
// ---------------------------------------------------------------------------------------------

function createTemporalGateway({ temporalAddress, temporalNamespace, temporalTaskQueue, temporalClient, logger }) {
  let connection;
  let client = temporalClient ?? null;
  let connecting = null;

  async function getClient() {
    if (client) return client;
    if (!temporalAddress) {
      throw clientError('Temporal is not configured', 503, 'TEMPORAL_UNAVAILABLE');
    }
    if (!connecting) {
      connecting = (async () => {
        try {
          const { Connection, Client } = await import('@temporalio/client');
          connection = await Connection.connect({ address: temporalAddress });
          client = new Client({ connection, namespace: temporalNamespace });
          return client;
        } catch (err) {
          connecting = null;
          logger?.error?.('[flow-executor] Temporal connect failed:', err);
          throw clientError('Temporal is unavailable', 503, 'TEMPORAL_UNAVAILABLE');
        }
      })();
    }
    return connecting;
  }

  return {
    getClient,
    taskQueue: temporalTaskQueue,
    async close() {
      try { await connection?.close?.(); } catch { /* best-effort */ }
      client = temporalClient ?? null;
      connection = undefined;
      connecting = null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The executor: one dispatch entrypoint `executeFlows({ operation, identity, ... })`.
// ---------------------------------------------------------------------------------------------

export function createFlowExecutor({
  store = createFlowStore(),
  temporalAddress,
  temporalNamespace = 'falcone-flows',
  temporalTaskQueue = 'flows-main',
  temporalClient,
  taskTypeCatalog,
  readApprovalRoles,
  readApprovalOverride,
  resolveSubFlow,
  // Per-tenant/workspace quota gate (change: add-flows-tenancy-isolation-limits). When absent the
  // flows API is unmetered (no-DB black-box default); production injects a gate backed by the
  // in-process catalog evaluator. A breach raises 429 QUOTA_EXCEEDED.
  quotaGate,
  now = Date.now,
  // Execution-plane audit sink. Definition writes use the transactional store outbox when present.
  // The in-memory test fallback sends definition events to this injected sink too.
  auditSink,
  // Trigger registry (change: add-flows-triggers). When injected (here or via setTriggerRegistry to
  // break the construction cycle), publishing a version registers its cron/webhook/platform-event
  // triggers and unpublish/delete deregisters them. The registry shares this executor's Temporal
  // client (it holds the ScheduleClient) and calls back into startTriggeredExecution for
  // platform-event-initiated starts. Absent -> no trigger plane (the flows API surface is unchanged).
  flowTriggerRegistry: injectedTriggerRegistry,
  // Maximum flow run duration; per-execution tokens expire WITH the run and never outlast it.
  maxRunDurationMs = DEFAULT_MAX_RUN_DURATION_MS,
  logger = console,
} = {}) {
  const temporal = createTemporalGateway({ temporalAddress, temporalNamespace, temporalTaskQueue, temporalClient, logger });
  // Mutable so main.mjs can attach the registry AFTER constructing the executor (the registry's
  // platform-event consumer calls back into this executor's startTriggeredExecution — a cycle).
  let flowTriggerRegistry = injectedTriggerRegistry;
  const signalWindows = new Map();

  function requireIdentity(identity) {
    if (!identity?.tenantId || !identity?.workspaceId) {
      throw clientError('Missing tenant identity', 401, 'UNAUTHENTICATED');
    }
  }

  // Authorize a flow-DEFINITION write (create / update / delete / publish-a-version) by the
  // verified caller's ROLE, not tenant/workspace membership alone (#760). The gateway strips
  // x-actor-roles for the flows route and the executor verifies the JWT itself, so the roles here
  // come from the verified token (identity.roles = realm_access.roles); on the kind path a
  // read-only `tenant_viewer` therefore arrives as roles:['tenant_viewer'].
  //
  // DENY unless the identity carries a positive write-capable admin role (#773). Empty/missing role
  // claims and API-key/dbRole identities are not structural admins. Cross-tenant access is already
  // denied upstream (server.mjs dispatch → CROSS_TENANT_VIOLATION) BEFORE executeFlows, so this gate
  // fires only for within-tenant callers and never weakens or reorders the cross-tenant path. Store
  // calls below stay scoped by the verified identity.tenantId / identity.workspaceId.
  function requireDefinitionWriteRole(identity) {
    const apiKeyIdentity = Boolean(identity?.dbRole || String(identity?.actorId ?? '').startsWith('apikey:'));
    if (apiKeyIdentity || !hasWriteCapableRole(identity?.roles)) {
      throw clientError(
        'Flow-definition writes require a write-capable tenant/workspace role',
        403,
        'FORBIDDEN',
      );
    }
  }

  // Enforce a quota dimension; a no-op when no gate is wired. Throws 429 on breach.
  async function enforceQuota(dimensionKey, { identity, currentUsage, attemptedAction } = {}) {
    if (!quotaGate) return;
    await quotaGate.enforce(dimensionKey, {
      tenantId: identity.tenantId,
      workspaceId: identity.workspaceId,
      currentUsage,
      attemptedAction,
    });
  }

  function definitionAuditEvent(eventType, identity, flowId, correlationId, flowVersion) {
    return buildFlowAuditEvent({
      eventType, tenantId: identity.tenantId, workspaceId: identity.workspaceId,
      actorId: identity.actorId ?? `apikey:${identity.roleName ?? 'service'}`,
      flowId, flowVersion, correlationId: correlationId ?? randomUUID(),
      outcome: 'succeeded', eventId: randomUUID(),
    });
  }

  async function mutateWithAudit(eventType, identity, flowId, correlationId, mutate, versionForResult) {
    const eventForResult = (result) => definitionAuditEvent(
      eventType, identity, flowId, correlationId, versionForResult?.(result),
    );
    if (store.withMutationAudit) return store.withMutationAudit(mutate, eventForResult);
    const result = await mutate(store);
    // The no-DB fallback retains its injectable sink for local and black-box tests.
    await emitAudit(eventType, { identity, flowId, flowVersion: versionForResult?.(result), correlationId });
    return result;
  }

  // Execution-plane events remain best-effort; definition events use the transactional outbox.
  async function emitAudit(eventType, { identity, flowId, flowVersion, executionId, triggerType, correlationId, nodeId, decision, eventId, matchedApprover, valuesGiven } = {}) {
    if (!auditSink) return;
    try {
      const event = buildFlowAuditEvent({
        eventType,
        tenantId: identity.tenantId,
        workspaceId: identity.workspaceId,
        actorId: identity.actorId ?? `apikey:${identity.roleName ?? 'service'}`,
        flowId,
        flowVersion,
        executionId,
        triggerType,
        correlationId: correlationId ?? randomUUID(),
        outcome: 'succeeded',
        eventId: eventId ?? randomUUID(),
        nodeId,
        decision,
        matchedApprover,
        valuesGiven,
      });
      await auditSink(event);
    } catch (err) {
      logger?.error?.('[flow-executor] audit emit failed:', err?.message ?? err);
    }
  }

  // Count this tenant+workspace's running executions (across all flows) for the
  // max_concurrent_executions usage. Tenant-scoped via the verified identity; never trusts a
  // client filter. A disconnected Temporal client reports zero (no-DB black-box default).
  async function countRunningExecutions({ identity }) {
    let client;
    try {
      client = await temporal.getClient();
    } catch (err) {
      if (err?.code === 'TEMPORAL_UNAVAILABLE') return 0;
      throw err;
    }
    const query = `tenantId = '${visibilityLiteral(identity.tenantId)}' AND workspaceId = '${visibilityLiteral(identity.workspaceId)}' AND ExecutionStatus = 'Running'`;
    let count = 0;
    for await (const exec of client.workflow.list({ query })) {
      const parsed = parseWorkflowId(exec.workflowId);
      if (parsed && parsed.tenantId === identity.tenantId) count += 1;
    }
    return count;
  }

  function visibilityLiteral(value) {
    return String(value).replaceAll("\\", "\\\\").replaceAll("'", "''");
  }

  async function countRecentStarts({ identity }) {
    let client;
    try {
      client = await temporal.getClient();
    } catch (err) {
      if (err?.code === 'TEMPORAL_UNAVAILABLE') return 0;
      throw err;
    }
    const since = new Date(now() - 60_000).toISOString();
    const query = `tenantId = '${visibilityLiteral(identity.tenantId)}' AND workspaceId = '${visibilityLiteral(identity.workspaceId)}' AND StartTime > '${since}'`;
    let count = 0;
    for await (const execution of client.workflow.list({ query })) {
      const parsed = parseWorkflowId(execution.workflowId);
      if (parsed?.tenantId === identity.tenantId && parsed.workspaceId === identity.workspaceId) count++;
    }
    return count;
  }

  async function enforceStartQuotas(identity, attemptedAction = 'flow.execution.start', nativeUsage = {}) {
    // Count dimensions are checked before mutation; concurrent requests near the boundary can
    // slightly overshoot. Temporal visibility shares start usage across executor replicas.
    await enforceQuota('flow_starts_per_minute', { identity, currentUsage: await countRecentStarts({ identity }) + (nativeUsage.starts ?? 0), attemptedAction });
    await enforceQuota('max_concurrent_executions', { identity, currentUsage: await countRunningExecutions({ identity }) + (nativeUsage.running ?? 0), attemptedAction });
  }

  // Only the opaque reference enters Temporal history. The credential stays in Postgres.
  function startInputFor({ identity, flowId, version, definition, state, executionTokenRef }) {
    return {
      definition,
      tenant: {
        tenantId: identity.tenantId, workspaceId: identity.workspaceId,
        flowId, flowVersion: String(version), executionTokenRef,
      },
      ...(state !== undefined ? { state } : {}),
    };
  }

  async function prepareCredential(identity, workflowId, client) {
    const credentials = store.executionCredentials;
    // Cleanup is bounded and demand-driven; no start error ever removes a credential.
    await credentials.sweep();
    for (const row of await credentials.unbound()) {
      try {
        const executions = [];
        const query = `WorkflowId = '${row.workflow_id.replaceAll("'", "''")}'`;
        for await (const execution of client.workflow.list({ query })) executions.push(execution);
        const runId = originalCredentialRun(row, executions);
        if (runId) {
          const description = await client.workflow.getHandle(row.workflow_id, runId).describe();
          if (Date.now() < +new Date(row.created_at) + 300_000 && matchesCredentialAttempt(row, description)) {
            await credentials.claim(row.ref_hash, runId);
          }
        }
      } catch { /* Visibility/store failures leave the row unbound for a later reconciliation. */ }
    }
    const token = await mintExecutionToken(identity.tenantId, identity.workspaceId, maxRunDurationMs);
    const credential = newExecutionCredential({ ...identity, workflowId, token });
    await credentials.insert(credential.row);
    return credential;
  }

  // triggerType (cron | webhook | platform_event | manual) is stamped on EVERY trigger-initiated
  // start (spec: triggerType search attribute) for the monitoring sibling (#366). A manual
  // API-driven start defaults to `manual`.
  function searchAttributesFor({ identity, flowId, version, triggerType = 'manual' }) {
    return {
      tenantId: [identity.tenantId],
      workspaceId: [identity.workspaceId],
      flowId: [flowId],
      flowVersion: [String(version)],
      triggerType: [triggerType],
    };
  }

  async function resolvePinnedVersion({ identity, flowId, requestedVersion }) {
    const includeDefinition = true;
    const row = requestedVersion == null
      ? await store.getLatestVersion({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, includeDefinition })
      : await store.getVersion({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version: requestedVersion, includeDefinition });
    if (!row) {
      throw clientError(
        requestedVersion == null ? 'No published version to execute' : `Version ${requestedVersion} not found`,
        404,
        'VERSION_NOT_FOUND',
      );
    }
    return row;
  }

  // -- Execution operations (Temporal-backed) -------------------------------------------------

  async function startExecution({ identity, flowId, version, input, triggerType = 'manual', workflowIdOverride }) {
    const workflowId = workflowIdOverride
      ? buildWorkflowId(identity.tenantId, identity.workspaceId, flowId, workflowIdOverride)
      : buildWorkflowId(identity.tenantId, identity.workspaceId, flowId);
    let client;
    // A deterministic delivery is already handled in ANY state, even if current quotas are
    // exhausted. Only NotFound proceeds to admission; infrastructure failures propagate.
    if (workflowIdOverride) {
      client = await temporal.getClient();
      try {
        const existing = await client.workflow.getHandle(workflowId).describe();
        return {
          executionId: workflowId, workflowId,
          version: existing.searchAttributes?.flowVersion?.[0] ?? version,
          status: existing.status?.name, deduplicated: true,
        };
      } catch (err) {
        if (!isWorkflowNotFound(err)) throw err;
      }
    }
    const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: version });
    assertTemporalSupports(pinned.definition);
    await enforceStartQuotas(identity);
    client ??= await temporal.getClient();
    // Mint the short-lived, tenant+workspace-scoped token; expiry never outlasts the run.
    const credential = await prepareCredential(identity, workflowId, client);
    let handle;
    try {
      handle = await client.workflow.start(WORKFLOW_TYPE, {
        workflowId,
        ...(workflowIdOverride ? { workflowIdReusePolicy: 'REJECT_DUPLICATE' } : {}),
        taskQueue: temporal.taskQueue,
        args: [startInputFor({ identity, flowId, version: pinned.version, definition: pinned.definition, state: input, executionTokenRef: credential.ref })],
        searchAttributes: searchAttributesFor({ identity, flowId, version: pinned.version, triggerType }),
        memo: { falconeCredentialAttempt: credential.row.attempt_id },
      });
    } catch (err) {
      // Duplicate workflow id (replayed webhook delivery / redelivered Kafka offset) -> the run
      // already exists; treat as an idempotent no-op (spec: no second execution started).
      if (isWorkflowAlreadyStarted(err)) {
        return { executionId: workflowId, workflowId, version: pinned.version, status: 'Running', deduplicated: true };
      }
      throw err;
    }
    const runId = handle.firstExecutionRunId ?? handle.runId;
    if (runId) await store.executionCredentials.claim(credential.row.ref_hash, runId);
    // Audit AFTER the Temporal ack (the run exists). Best-effort; never fails the request.
    await emitAudit(FLOW_AUDIT_EVENT_TYPES.EXECUTION_STARTED, { identity, flowId, flowVersion: pinned.version, executionId: workflowId, triggerType });
    return {
      executionId: workflowId,
      workflowId,
      runId: handle.firstExecutionRunId ?? handle.runId ?? null,
      version: pinned.version,
      status: 'Running',
    };
  }

  // Start a flow execution from a trigger (webhook / platform-event). Shares startExecution so the
  // triggerType search attribute + audit + execution-token minting are identical to a manual start;
  // the deterministic workflowIdOverride gives idempotent (replay-safe) delivery. Quota gates still
  // apply (a flood of webhook deliveries is metered exactly like manual starts).
  async function startTriggeredExecution({ identity, flowId, version, input, triggerType, workflowIdOverride }) {
    return startExecution({ identity, flowId, version, input, triggerType, workflowIdOverride });
  }

  // Inbound webhook ingestion (spec: POST .../triggers/webhooks/{triggerId}). Verify the HMAC
  // signature against the per-trigger secret BEFORE any Temporal call; an invalid/missing signature
  // is 401 with NO run started. A valid signature starts the bound flow with triggerType=webhook and
  // a deterministic workflow id derived from the delivery id (replay dedup -> 202, no second run).
  async function handleWebhookTrigger({ identity, triggerId, rawBody, signatureHeader, deliveryId, payload }) {
    if (!flowTriggerRegistry?.verifyWebhook) {
      throw clientError('Flow triggers are not enabled', 501, 'TRIGGERS_DISABLED');
    }
    const ok = await flowTriggerRegistry.verifyWebhook({ identity, triggerId, rawBody, signatureHeader });
    if (!ok) {
      throw clientError('Invalid webhook signature', 401, 'INVALID_SIGNATURE');
    }
    // triggerId is `{flowId}:webhook:{path}`; the flowId is the leading segment.
    const flowId = triggerId.split(':')[0];
    // Replay dedup: a deterministic workflow id from the delivery id. A replayed delivery reuses the
    // same id -> Temporal makes the second start a no-op (startExecution returns { deduplicated }).
    const workflowIdOverride = `wh-${triggerId}-${deliveryId ?? randomUUID()}`.replace(/:/g, '_');
    const result = await startTriggeredExecution({
      identity, flowId, version: null, input: payload, triggerType: 'webhook', workflowIdOverride,
    });
    return { accepted: true, executionId: result.executionId, deduplicated: result.deduplicated ?? false };
  }

  // Build the tenant-scoped visibility query. `tenantId` + `workspaceId` are ALWAYS injected from
  // the verified identity and are NOT overridable; flowId narrows further; an optional
  // ExecutionStatus refines. Any client-supplied `clientQuery` is sanitized: every `tenantId`/
  // `workspaceId` clause is STRIPPED before the residue is AND-joined with the server clause, so
  // a crafted filter can never broaden or override the tenant boundary (spec D2 / task 1.8).
  function visibilityQuery({ identity, flowId, status, clientQuery }) {
    const terms = [
      `tenantId = '${identity.tenantId}'`,
      `workspaceId = '${identity.workspaceId}'`,
    ];
    if (flowId) terms.push(`flowId = '${flowId}'`);
    if (status) terms.push(`ExecutionStatus = '${String(status)}'`);
    const residue = sanitizeClientQuery(clientQuery);
    if (residue) terms.push(`(${residue})`);
    return terms.join(' AND ');
  }

  async function listExecutions({ identity, flowId, status, clientQuery }) {
    const client = await temporal.getClient();
    const query = visibilityQuery({ identity, flowId, status, clientQuery });
    const items = [];
    for await (const exec of client.workflow.list({ query })) {
      // Defense in depth: only surface runs whose workflow id is owned by the caller.
      const parsed = parseWorkflowId(exec.workflowId);
      if (!parsed || parsed.tenantId !== identity.tenantId) continue;
      items.push({
        executionId: exec.workflowId,
        workflowId: exec.workflowId,
        runId: exec.runId,
        triggerType: exec.searchAttributes?.triggerType?.[0] ?? 'unknown',
        version: exec.searchAttributes?.flowVersion?.[0] ?? null,
        status: exec.status?.name ?? exec.status ?? null,
        startedAt: exec.startTime ?? null,
        closedAt: exec.closeTime ?? null,
      });
    }
    return { items };
  }

  // Check both backends: a flow can retain runs from before a backend migration.
  async function hasActiveExecutions({ identity, flowId, workflowBackend }) {
    if (await workflowBackend?.hasActiveExecutions?.({ identity, flowId })) return true;
    let client;
    try {
      client = await temporal.getClient();
    } catch (err) {
      if (err?.code === 'TEMPORAL_UNAVAILABLE') return false;
      throw err;
    }
    const query = `${visibilityQuery({ identity, flowId })} AND ExecutionStatus = 'Running'`;
    for await (const exec of client.workflow.list({ query })) {
      const parsed = parseWorkflowId(exec.workflowId);
      if (parsed && parsed.tenantId === identity.tenantId) return true;
    }
    return false;
  }

  function isTemporalUnavailable(error) {
    return error && (error.name === 'ServiceError'
      || [14, 'UNAVAILABLE', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'TEMPORAL_UNAVAILABLE'].includes(error.code)
      || isTemporalUnavailable(error.cause));
  }

  async function getExecution({ identity, flowId, executionId }) {
    // Prefix check FIRST: never fetch Temporal history for a foreign workflow id (404).
    assertOwnedWorkflowId(executionId, identity, { workspaceId: identity.workspaceId, flowId });
    const client = await temporal.getClient();
    const handle = client.workflow.getHandle(executionId);
    let described;
    try {
      described = await handle.describe();
    } catch (err) {
      if (isTemporalUnavailable(err)) throw clientError('Temporal is unavailable', 503, 'TEMPORAL_UNAVAILABLE');
      throw clientError('Execution not found', 404, 'EXECUTION_NOT_FOUND');
    }
    const events = [];
    try {
      const history = await handle.fetchHistory();
      for (const ev of history?.events ?? []) {
        const activityId = ev?.activityTaskScheduledEventAttributes?.activityId;
        if (activityId) {
          // Map ActivityTaskScheduled.activityId VERBATIM to the DSL node id (drop any
          // `#<loop>` suffix) per the #359 naming convention.
          const hashIdx = activityId.indexOf('#');
          events.push({ nodeId: hashIdx === -1 ? activityId : activityId.slice(0, hashIdx), eventId: String(ev.eventId ?? ''), type: 'ActivityScheduled' });
        }
      }
    } catch (err) {
      if (isTemporalUnavailable(err)) throw clientError('Temporal is unavailable', 503, 'TEMPORAL_UNAVAILABLE');
      logger?.error?.('[flow-executor] fetchHistory failed:', err);
    }
    return {
      executionId,
      workflowId: executionId,
      status: normaliseTemporalStatus(described.status?.name ?? described.status),
      version: described.searchAttributes?.flowVersion?.[0] ?? null,
      startedAt: described.startTime ?? null,
      closedAt: described.closeTime ?? null,
      input: null,
      result: null,
      events,
    };
  }

  // Temporal raises a WorkflowNotFoundError for BOTH a run that never existed AND one that has
  // already closed ("workflow execution already completed"). Detect by error NAME (the @temporalio
  // /client class is loaded dynamically in main.mjs, never statically here — the executor module
  // also boots in the no-Temporal in-memory black-box mode). `code === 5` is the gRPC NOT_FOUND
  // status, kept as a defensive fallback. Without this mapping the raw error has no `.statusCode`
  // and the central catch in server.mjs surfaces it as a 500 CONTROL_PLANE_ERROR (#677).
  function isWorkflowNotFound(err) {
    return err?.name === 'WorkflowNotFoundError' || err?.code === 5;
  }

  async function cancelExecution({ identity, flowId, executionId }) {
    // Mutating run path: a foreign prefix is 403 (spec scenario), not 404.
    assertOwnedWorkflowId(executionId, identity, { workspaceId: identity.workspaceId, flowId, forbid: true });
    const client = await temporal.getClient();
    const handle = client.workflow.getHandle(executionId);
    try {
      await handle.cancel();
    } catch (err) {
      // A missing or already-closed run is a client error (404), not a 500 — mirrors getExecution.
      // Any OTHER error (e.g. TEMPORAL_UNAVAILABLE) is re-thrown unchanged so it still surfaces 500.
      if (isWorkflowNotFound(err)) throw clientError('Execution not found', 404, 'EXECUTION_NOT_FOUND');
      throw err;
    }
    await emitAudit(FLOW_AUDIT_EVENT_TYPES.EXECUTION_CANCELLED, { identity, flowId, executionId });
    return { executionId, workflowId: executionId, status: 'Cancelling' };
  }

  async function retryExecution({ identity, flowId, executionId, from }) {
    if (from !== undefined) throw clientError('This workflow engine does not support continuation. Run again from the beginning explicitly.', 400, 'RUN_CONTINUATION_UNSUPPORTED');
    assertOwnedWorkflowId(executionId, identity, { workspaceId: identity.workspaceId, flowId, forbid: true });
    await enforceStartQuotas(identity, 'flow.execution.retry');
    const client = await temporal.getClient();
    // Recover the original pinned version + input from the source run, then start a fresh run
    // with the SAME version + input. The original run is unaffected.
    const source = client.workflow.getHandle(executionId);
    const described = await source.describe();
    const version = described.searchAttributes?.flowVersion?.[0] ?? null;
    const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: version });
    assertTemporalSupports(pinned.definition);
    const workflowId = buildWorkflowId(identity.tenantId, identity.workspaceId, flowId);
    // A retry is a fresh run → mint a fresh per-execution token scoped to the caller.
    const credential = await prepareCredential(identity, workflowId, client);
    const handle = await client.workflow.start(WORKFLOW_TYPE, {
      workflowId,
      taskQueue: temporal.taskQueue,
      args: [startInputFor({ identity, flowId, version: pinned.version, definition: pinned.definition, executionTokenRef: credential.ref })],
      searchAttributes: searchAttributesFor({ identity, flowId, version: pinned.version }),
      memo: { falconeCredentialAttempt: credential.row.attempt_id },
    });
    const runId = handle.firstExecutionRunId ?? handle.runId;
    if (runId) await store.executionCredentials.claim(credential.row.ref_hash, runId);
    await emitAudit(FLOW_AUDIT_EVENT_TYPES.EXECUTION_RETRY, { identity, flowId, flowVersion: pinned.version, executionId: workflowId });
    return {
      executionId: workflowId,
      workflowId,
      runId: handle.firstExecutionRunId ?? handle.runId ?? null,
      version: pinned.version,
      retriedFrom: executionId,
      status: 'Running',
    };
  }

  // Reserve synchronously before the first await, so concurrent calls cannot all observe the
  // same headroom. This window is per replica; start rates instead use shared visibility.
  function reserveSignalSlot(identity) {
    const key = JSON.stringify([identity.tenantId, identity.workspaceId]);
    const window = signalWindows.get(key) ?? new Set();
    const timestamp = now();
    for (const slot of window) if (slot.timestamp <= timestamp - 60_000) window.delete(slot);
    const currentUsage = window.size;
    const reservation = { timestamp };
    window.add(reservation);
    signalWindows.set(key, window);
    return {
      enforce: () => enforceQuota('flow_signal_rate_per_minute', { identity, currentUsage, attemptedAction: 'flow.signal' }),
      release() {
        window.delete(reservation);
        if (window.size === 0 && signalWindows.get(key) === window) signalWindows.delete(key);
      },
    };
  }

  async function approvalPolicy({ identity, flowId, flowVersion, nodeId, authorization }) {
    if (flowVersion == null) throw clientError('Cannot resolve the pinned approval version', 422, 'UNKNOWN_SIGNAL');
    const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: flowVersion });
    if (!nodeId && !pinned.definition.nodes?.some(node => node.type === 'approval' && node.approvers !== undefined)) return { canDecide: true, matchedApprover: null };
    const node = pinned.definition.nodes?.find(node => node.id === nodeId && node.type === 'approval');
    if (!node) throw clientError('Unknown approval step', 422, 'UNKNOWN_SIGNAL');
    const matchedApprover = await matchApprover(node, identity, readApprovalRoles, authorization, readApprovalOverride);
    return { approvers: node.approvers, matchedApprover, canDecide: true };
  }

  async function sendSignal({ identity, flowId, executionId, signalName, payload, authorization }) {
    assertOwnedWorkflowId(executionId, identity, { workspaceId: identity.workspaceId, flowId, forbid: true });
    const slot = reserveSignalSlot(identity);
    let delivered = false;
    try {
      await slot.enforce();
      // Validate against the pinned version's allowlist before delivering the signal.
      // Fetch the run's pinned version from its search attribute.
      const client = await temporal.getClient();
      const source = client.workflow.getHandle(executionId);
      let described;
      try {
        described = await source.describe();
      } catch {
        throw clientError('Execution not found', 404, 'EXECUTION_NOT_FOUND');
      }
      const version = described.searchAttributes?.flowVersion?.[0] ?? null;
      let allow;
      try {
        const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: version });
        allow = signalAllowlist(pinned.definition);
      } catch {
        // Risk note: a malformed pinned definition rejects the signal rather than forwarding it.
        throw clientError('Cannot resolve signal allowlist for this execution', 422, 'UNKNOWN_SIGNAL');
      }
      if (!allow.has(signalName)) {
        throw clientError(`Unknown signal "${signalName}"`, 422, 'UNKNOWN_SIGNAL');
      }
      // The DSL approval channel is the single `flowApproval` Temporal signal; the public
      // signalName (an approval node id or the human-approval alias) is carried in the payload's
      // nodeId so the interpreter routes it to the right approval node.
      const nodeId = signalName === HUMAN_APPROVAL_ALIAS ? (payload?.nodeId ?? undefined) : signalName;
      const policy = await approvalPolicy({ identity, flowId, flowVersion: version, nodeId, authorization });
      if (payload?.values !== undefined) throw clientError('This workflow engine does not take values with an approval', 422, 'APPROVAL_VALUES_UNSUPPORTED');
      try {
        await source.signal(APPROVAL_SIGNAL, {
          approved: payload?.approved ?? true,
          actor: identity.actorId,
          ...(nodeId ? { nodeId } : {}),
        });
      } catch (err) {
        // describe() above succeeds for a terminal run, but signalling a closed (or vanished) run
        // raises WorkflowNotFoundError → that is a "not running" client error (409), not a 500. Any
        // OTHER error is re-thrown unchanged so genuine infra failures still surface as 500.
        if (isWorkflowNotFound(err)) throw clientError('Execution is not running', 409, 'EXECUTION_NOT_RUNNING');
        throw err;
      }
      delivered = true;
      await emitAudit(FLOW_AUDIT_EVENT_TYPES.SIGNAL_SENT, { identity, flowId, flowVersion: version, executionId, nodeId, decision: payload?.approved === false ? 'rejected' : 'approved', matchedApprover: policy.matchedApprover });
      return { executionId, workflowId: executionId, signal: signalName, delivered: true };
    } finally {
      if (!delivered) slot.release();
    }
  }

  // -- Definition / version operations (Postgres / in-memory store) ---------------------------

  function parseDefinitionInput(body) {
    // Accept either definition_yaml (canonical) or an inline definition object. The parsed JSON
    // is what the validator + runtime consume; the YAML is round-tripped for the editor.
    let definitionYaml = body.definition_yaml ?? body.definitionYaml ?? null;
    let definition = body.definition ?? body.definition_json ?? body.definitionJson ?? undefined;
    if (definition === undefined && definitionYaml) {
      try {
        definition = parseYaml(definitionYaml) ?? {};
      } catch {
        throw clientError('definition_yaml is not valid YAML', 422, 'INVALID_YAML');
      }
    }
    return { definitionYaml, definition: definition ?? {} };
  }

  async function createDefinition({ identity, flowId, body, correlationId, nativeFlow }) {
    const name = body.name;
    if (!name) throw clientError('name is required', 400, 'NAME_REQUIRED');
    // The tenant catalog limit is applied per workspace. Count checks precede mutation, so
    // concurrent creates/publishes at the boundary can slightly overshoot.
    let currentUsage;
    if (quotaGate) {
      const existing = await store.listDefinitions({ tenantId: identity.tenantId, workspaceId: identity.workspaceId });
      currentUsage = existing.length;
    }
    await enforceQuota('max_flows', { identity, currentUsage, attemptedAction: 'flow.create' });
    const id = flowId ?? body.flow_id ?? body.flowId ?? randomUUID();
    const { definitionYaml, definition } = parseDefinitionInput(body);
    // Reject a structurally-malformed definition at create time (#625) — e.g. a task node carrying
    // `params`/`parameters` instead of `input`, or an unsupported top-level shape — so the author
    // gets a 400 now instead of a misleading activity failure at execution. An empty draft (no
    // definition) is allowed; validate/publish enforce the schema once a definition exists.
    assertWriteDefinitionSchema(definition);
    if (nativeFlow) assertNativeStepsAvailable(definition);
    const created = await mutateWithAudit(FLOW_AUDIT_EVENT_TYPES.DEFINITION_CREATED, identity, id, correlationId, (tx) => tx.createDefinition({
      tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId: id, name,
      definitionYaml, definition, dslApiVersion: definition.apiVersion ?? body.dsl_api_version ?? 'v1.0',
      createdBy: identity.actorId,
    }));
    return created;
  }

  async function getDefinitionOr404({ identity, flowId }) {
    const def = await store.getDefinition({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
    if (!def) throw clientError('Flow not found', 404, 'FLOW_NOT_FOUND');
    return def;
  }

  async function validateEventTopics(parsed, identity) {
    for (const [index, trigger] of (parsed.triggers ?? []).entries()) if (trigger.kind === 'platform-event') {
      try {
        const topic = validateEventTrigger(trigger);
        if (store.eventTriggers?.resolveEventTopic && !await store.eventTriggers.resolveEventTopic({ ...identity, topic })) throw clientError('Workspace topic not found', 422, 'INVALID_EVENT_TOPIC');
      } catch (error) {
        if (['INVALID_EVENT_TOPIC', 'INVALID_EVENT_FILTER'].includes(error.code)) {
          error.errors = [{ code: error.code, nodeId: `triggers[${index}]`, path: `/triggers/${index}/${error.code === 'INVALID_EVENT_FILTER' ? 'filter' : 'topic'}`, message: error.message }];
        }
        throw error;
      }
    }
  }

  async function validateDraft({ identity, flowId, nativeFlow }) {
    const def = await getDefinitionOr404({ identity, flowId });
    const parsed = resolveParsedDefinition(def);
    const result = await runValidation(parsed, { taskTypeCatalog, resolveSubFlow, store, identity, nativeFlow, flowId });
    if (!result.ok) throw validationError(result);
    await validateEventTopics(parsed, identity);
    if (nativeFlow) { assertNativeStartable(parsed); assertNativeStepsAvailable(parsed); }
    return { valid: true };
  }

  async function publishVersion({ identity, flowId, correlationId, nativeFlow, acceptNativeDefinition }) {
    const def = await getDefinitionOr404({ identity, flowId });
    let parsed = resolveParsedDefinition(def);
    const result = await runValidation(parsed, { taskTypeCatalog, resolveSubFlow, store, identity, nativeFlow, flowId });
    if (!result.ok) throw validationError(result);
    await validateEventTopics(parsed, identity);
    if (nativeFlow) assertNativeStartable(parsed);
    if (nativeFlow || process.env.NODE_ENV === 'production') assertHookSecretKey(parsed.triggers);
    // Published-version quota gate (per flow). Usage = current published versions of this flow.
    let currentUsage;
    if (quotaGate) {
      const existing = await store.listVersions({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
      currentUsage = existing.length;
    }
    await enforceQuota('max_flow_versions', { identity, currentUsage, attemptedAction: 'flow.publish' });
    const eventStartOffsets = await flowTriggerRegistry?.captureEventTriggers?.(flowId, parsed.triggers, identity) ?? {};
    const created = await mutateWithAudit(FLOW_AUDIT_EVENT_TYPES.VERSION_PUBLISHED, identity, flowId, correlationId, async (tx) => {
      await tx.lockReferences?.(identity);
      if (nativeFlow) {
        await tx.lockReferenceRows?.(identity, [flowId, ...subFlowReferences(parsed).map(step => step.flowId)]);
        parsed = await pinNativeSubFlows({ definition: parsed, flowId, identity, store: tx, acceptDefinition: acceptNativeDefinition });
        const result = await runValidation(parsed, { taskTypeCatalog, resolveSubFlow, store: tx, identity, nativeFlow, flowId });
        if (!result.ok) throw validationError(result);
        assertNativeStepsAvailable(parsed);
      }
      return tx.insertVersion({
        tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId,
        definitionYaml: def.definitionYaml, definition: parsed,
        dslApiVersion: parsed.apiVersion ?? def.dslApiVersion ?? 'v1.0', createdBy: identity.actorId, nativeScheduling: nativeFlow, scheduleNow: now(), eventStartOffsets,
      });
    }, (row) => row.version);

    // Public hook addresses and secrets were synchronized in the publication transaction.
    // Initial secrets are returned once. Legacy listeners update their registrations after commit;
    // in-flight runs retain their pinned version.
    let triggers;
    if (flowTriggerRegistry) {
      const triggerDefs = Array.isArray(parsed?.triggers) ? parsed.triggers : [];
      try {
        triggers = created.version === 1
          ? await flowTriggerRegistry.registerTriggers(flowId, created.version, triggerDefs, identity)
          : await flowTriggerRegistry.swapTriggers(flowId, created.version - 1, created.version, triggerDefs, identity);
      } catch (err) {
        // Trigger registration failure must surface (a published version with no live triggers is a
        // silent broken automation) — but the version row already exists, so re-publish is safe
        // (idempotent upserts). Re-raise so the publish response is a clear error.
        logger?.error?.('[flow-executor] trigger registration failed:', err?.message ?? err);
        throw clientError('Trigger registration failed', 502, 'TRIGGER_REGISTRATION_FAILED');
      }
    }
    // Legacy registry secrets are refreshed on publish and must remain available to existing callers.
    if (created.webhooks && (triggers || created.webhooks.length)) {
      triggers = { ...triggers, [flowTriggerRegistry ? 'publicWebhooks' : 'webhooks']: created.webhooks };
    }
    return { flowId, version: created.version, createdAt: created.createdAt, ...(triggers ? { triggers } : {}) };
  }

  // -- Schedule management (change: add-flow-schedule-management-api / #680) -------------------
  // Tenant/workspace-scoped operate-in-place surface over the per-flow Temporal Schedule created on
  // publish. Structural isolation: every per-flow op derives the schedule id from the VERIFIED
  // identity (tenantId) + the workspace-ownership-validated path (workspaceId) via scheduleIdFor,
  // so a foreign flowId resolves to an id that does not exist -> Temporal NOT_FOUND -> 404 (never
  // 500, never reveals existence). The list op filters by the same `{tenant}:{ws}:` prefix.

  function requireScheduleGateway() {
    const gateway = flowTriggerRegistry?.scheduleGateway;
    if (!gateway) {
      // The trigger plane (and therefore the schedule gateway) is not wired — the schedule
      // surface is unavailable rather than producing an opaque 500.
      throw clientError('Flow scheduling is not enabled', 501, 'FLOW_SCHEDULING_DISABLED');
    }
    return gateway;
  }

  // Parse a `{tenantId}:{workspaceId}:{flowId}` schedule id back into its parts. tenant/workspace
  // ids never contain ':' (slugs); the flowId is the remainder so a ':' in a flow id is preserved.
  function parseScheduleId(scheduleId, { tenantId, workspaceId }) {
    const prefix = `${tenantId}:${workspaceId}:`;
    return { flowId: scheduleId.startsWith(prefix) ? scheduleId.slice(prefix.length) : undefined };
  }

  // The cron expression(s) the user PUBLISHED for a flow, read from the authoritative stored flow
  // definition (the latest published version's `cron` trigger declarations). This is the source of
  // truth for `cron` in the schedule response: the real Temporal SDK COMPILES a cron expression into
  // structured `calendars` and a describe()/list() `ScheduleSpecDescription` OMITS `cronExpressions`
  // (always undefined in production), so reading it back from Temporal would always yield `[]`. We
  // instead round-trip the user's own cron string from the published definition. Returns `[]` on any
  // miss (no published version, no triggers, no cron trigger) — never throws (the caller already
  // resolved the schedule; this is a best-effort enrichment that must not turn a 200 into a 500).
  async function cronExpressionsForFlow({ identity, flowId }) {
    if (!flowId) return [];
    try {
      const row = await store.getLatestVersion({
        tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, includeDefinition: true,
      });
      const triggers = Array.isArray(row?.definition?.triggers) ? row.definition.triggers : [];
      return triggers
        .filter((t) => t?.kind === 'cron' && typeof t?.schedule === 'string' && t.schedule.length > 0)
        .map((t) => t.schedule);
    } catch (err) {
      logger?.error?.('[flow-executor] cron lookup for schedule response failed:', err?.message ?? err);
      return [];
    }
  }

  // Normalise a Temporal ScheduleDescription / ScheduleSummary into a small, STABLE response shape.
  // Never leaks raw Temporal internals (the SDK `raw` field, proto payloads, Date objects). `paused`
  // comes from the describe/summary state; `nextActionTimes` are ISO-8601 strings; `cron` is the
  // AUTHORITATIVE published cron expression(s) when supplied (see cronExpressionsForFlow — Temporal
  // omits them from a describe that only carries structured calendars), falling back to any
  // `cronExpressions` the SDK does surface, else `[]`.
  function normalizeSchedule(schedule, { tenantId, workspaceId, flowId, cron } = {}) {
    const scheduleId = schedule?.scheduleId ?? scheduleIdFor(tenantId, workspaceId, flowId);
    const resolvedFlowId = flowId ?? parseScheduleId(scheduleId, { tenantId, workspaceId }).flowId;
    const toIso = (value) => (value instanceof Date ? value.toISOString() : (typeof value === 'string' ? value : null));
    const nextActionTimes = Array.isArray(schedule?.info?.nextActionTimes)
      ? schedule.info.nextActionTimes.map(toIso).filter((v) => v !== null)
      : [];
    const recentActions = Array.isArray(schedule?.info?.recentActions)
      ? schedule.info.recentActions.slice(-10).map((entry) => ({
          scheduledAt: toIso(entry?.scheduledAt),
          takenAt: toIso(entry?.takenAt),
          workflowId: entry?.action?.workflow?.workflowId ?? null,
        }))
      : [];
    // Prefer the authoritative published cron; fall back to whatever Temporal surfaced (normally none).
    const resolvedCron = Array.isArray(cron) && cron.length > 0
      ? [...cron]
      : (Array.isArray(schedule?.spec?.cronExpressions) ? [...schedule.spec.cronExpressions] : []);
    return {
      scheduleId,
      flowId: resolvedFlowId,
      workspaceId,
      paused: schedule?.state?.paused === true,
      note: schedule?.state?.note ?? null,
      cron: resolvedCron,
      nextActionTimes,
      recentActions,
      ...(schedule?.lastResult !== undefined ? { lastResult: schedule.lastResult, lastRunId: schedule.lastRunId, lastPlannedAt: schedule.lastPlannedAt } : {}),
    };
  }

  async function listSchedules({ identity }) {
    const gateway = requireScheduleGateway();
    // The prefix is the SOLE isolation boundary — only this tenant's + this validated workspace's
    // schedules are returned, even though Temporal's list spans the whole namespace.
    const prefix = `${identity.tenantId}:${identity.workspaceId}:`;
    const summaries = await gateway.listSchedulesByPrefix({ prefix });
    // Enrich each entry with its authoritative published cron (Temporal's list summary omits it).
    // Bounded to this one workspace's schedules; each lookup is the same tenant-scoped store read.
    const items = await Promise.all(summaries.map(async (s) => {
      const flowId = parseScheduleId(s?.scheduleId ?? '', { tenantId: identity.tenantId, workspaceId: identity.workspaceId }).flowId;
      const cron = await cronExpressionsForFlow({ identity, flowId });
      return normalizeSchedule(s, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, cron });
    }));
    return { items };
  }

  async function getSchedule({ identity, flowId }) {
    const gateway = requireScheduleGateway();
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    const description = await gateway.describeSchedule({ scheduleId });
    if (!description) throw clientError('Schedule not found', 404, 'SCHEDULE_NOT_FOUND');
    const cron = await cronExpressionsForFlow({ identity, flowId });
    const result = normalizeSchedule(description, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, cron });
    const published = await store.getLatestVersion({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, includeDefinition: true });
    const lasts = store.pool ? (await store.pool.query('SELECT trigger_id,execution_id,started_at FROM flow_trigger_last_runs WHERE tenant_id=$1 AND workspace_id=$2 AND flow_id=$3', [identity.tenantId, identity.workspaceId, flowId])).rows : [];
    const triggerCounts = new Map();
    result.starts = (published?.definition?.triggers ?? []).filter(trigger => ['cron','platform-event'].includes(trigger.kind)).map(trigger => {
      const baseId = triggerIdFor(flowId, trigger), ordinal = triggerCounts.get(baseId) ?? 0;
      triggerCounts.set(baseId, ordinal + 1);
      const triggerId = ordinal ? `${baseId}:${ordinal}` : baseId, last = lasts.find(row => row.trigger_id === triggerId);
      const native = description.starts?.find(row => row.triggerId === triggerId);
      const nextTimes = [];
      if (!description.starts && trigger.kind === 'cron' && !result.paused) {
        let at = now();
        try { for (let i = 0; i < 5; i++) { at = nextFlowCron(trigger.schedule, 'UTC', at); nextTimes.push(new Date(at).toISOString()); } } catch { /* Older schedules may use Temporal-only syntax. */ }
      }
      return { triggerId, lastRunKnown: Boolean(native || last || trigger.kind !== 'cron' || (cron.length === 1 && result.recentActions.length > 0)), kind: trigger.kind, schedule: trigger.schedule, timezone: trigger.options?.timezone ?? 'UTC', topic: trigger.topic ?? trigger.eventType,
        paused: native?.paused ?? result.paused, nextActionTimes: (native?.paused ?? result.paused) ? [] : native?.nextActionTimes ?? nextTimes,
        lastExecutionId: last?.execution_id ?? native?.lastExecutionId ?? (trigger.kind === 'cron' && cron.length === 1 ? result.recentActions.at(-1)?.workflowId : null) ?? null, lastStartedAt: last?.started_at?.toISOString() ?? null };
    });
    if (result.paused) result.nextActionTimes = [];
    return result;
  }

  async function pauseSchedule({ identity, flowId }) {
    const gateway = requireScheduleGateway();
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    const description = await gateway.pauseSchedule({ scheduleId, note: 'Paused via Flows API' });
    if (!description) throw clientError('Schedule not found', 404, 'SCHEDULE_NOT_FOUND');
    const cron = await cronExpressionsForFlow({ identity, flowId });
    return normalizeSchedule(description, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, cron });
  }

  async function resumeSchedule({ identity, flowId }) {
    const gateway = requireScheduleGateway();
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    const description = await gateway.unpauseSchedule({ scheduleId, note: 'Resumed via Flows API' });
    if (!description) throw clientError('Schedule not found', 404, 'SCHEDULE_NOT_FOUND');
    const cron = await cronExpressionsForFlow({ identity, flowId });
    return normalizeSchedule(description, { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, cron });
  }

  async function triggerSchedule({ identity, flowId }) {
    const gateway = requireScheduleGateway();
    if (!gateway.native) await enforceStartQuotas(identity);
    const scheduleId = scheduleIdFor(identity.tenantId, identity.workspaceId, flowId);
    const triggered = await gateway.triggerSchedule({ scheduleId, ...(gateway.native ? { identity } : {}) });
    if (!triggered) throw clientError('Schedule not found', 404, 'SCHEDULE_NOT_FOUND');
    return { status: 'triggered', scheduleId };
  }

  // -- Dispatch -------------------------------------------------------------------------------

  const nativeStartServices = {
      async nativeDefinition({ identity, flowId, version }) { return (await resolvePinnedVersion({ identity, flowId, requestedVersion: version })).definition; },
      async prepareTemporalWebhookStart({ identity, flowId, version, input }) {
        const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: version });
        assertTemporalSupports(pinned.definition);
        const workflowIdOverride = `webhook-${randomUUID()}`;
        return { backend: 'temporal', identity, flowId, version: pinned.version, workflowIdOverride,
          workflowId: buildWorkflowId(identity.tenantId, identity.workspaceId, flowId, workflowIdOverride),
          body: { idempotencyKey: randomUUID(), input } };
      },
      prepareNativeCredential: ({ identity, workflowId }) => prepareCredential(identity, workflowId, null),
      async prepareNativeStart({ identity, flowId, version, nativeUsage, triggerType, from }) {
        if (from === 'failed' && !await store.getDefinition({ ...identity, flowId })) throw clientError('Flow not found', 404, 'FLOW_NOT_FOUND');
        const pinned = await resolvePinnedVersion({ identity, flowId, requestedVersion: version });
        await enforceStartQuotas(identity, 'flow.execution.start', quotaGate && nativeUsage ? await nativeUsage() : {});
        const workflowId = buildWorkflowId(identity.tenantId, identity.workspaceId, flowId, `native-${randomUUID()}`);
        const credential = ['cron', 'webhook', 'platform_event'].includes(triggerType) ? undefined : await prepareCredential(identity, workflowId, null);
        return { identity, flowId, version: pinned.version, definition: pinned.definition, workflowId, credential };
      },
      async acceptNativeCancel({ identity, flowId, executionId }) {
        await emitAudit(FLOW_AUDIT_EVENT_TYPES.EXECUTION_CANCELLED, { identity, flowId, executionId });
      },
      authorizeNativeApproval: approvalPolicy,
      async describeNativeApproval(params) {
        const pinned = await resolvePinnedVersion({ identity: params.identity, flowId: params.flowId, requestedVersion: params.flowVersion });
        const node = pinned.definition.nodes?.find(node => node.id === params.nodeId && node.type === 'approval');
        if (!node) return { canDecide: false };
        try {
          await matchApprover(node, params.identity, readApprovalRoles, params.authorization, readApprovalOverride);
          // The form is shown to those who may decide, and to nobody else.
          return { approvers: node.approvers, canDecide: true, ...(node.form ? { form: node.form } : {}) };
        }
        catch (error) {
          if (![403, 503].includes(error.statusCode)) throw error;
          return { approvers: node.approvers, canDecide: false };
        }
      },
      async reserveNativeSignal({ identity }) {
        const slot = reserveSignalSlot(identity);
        try { await slot.enforce(); } catch (error) { slot.release(); throw error; }
        return slot.release;
      },
      // The comment and the form values are deliberately not passed to the audit.
      async acceptNativeDecision({ identity, flowId, executionId, flowVersion, nodeId, approved, eventId, matchedApprover, valuesGiven }) {
        await emitAudit(FLOW_AUDIT_EVENT_TYPES.SIGNAL_SENT, { identity, flowId, flowVersion, executionId, nodeId, decision: approved ? 'approved' : 'rejected', eventId, matchedApprover, valuesGiven });
      },
      async acceptNativeStart(prepared, runId) {
        // Expired credentials may have been swept during an outage; retain the accepted run
        // so recovery can settle it and cancel it if its flow has since been deleted.
        const bound = await store.executionCredentials.claim(prepared.credential.row.ref_hash, runId);
        if (['cron', 'webhook', 'platform_event'].includes(prepared.triggerType) && bound && bound.run_id !== runId) throw clientError('Scheduled run credential binding is unavailable', 503, 'WORKFLOW_BACKEND_UNAVAILABLE');
        await emitAudit(FLOW_AUDIT_EVENT_TYPES.EXECUTION_STARTED, {
          identity: prepared.identity, flowId: prepared.flowId, flowVersion: prepared.version,
          executionId: prepared.workflowId, triggerType: prepared.triggerType ?? 'manual',
          eventId: ['cron', 'webhook', 'platform_event'].includes(prepared.triggerType) ? `${prepared.triggerType}-start:${runId}` : undefined,
        });
      },
  };

  async function executeFlows(params = {}, { workflowBackend } = {}) {
    requireIdentity(params.identity);
    if (!workflowBackend) return executeTemporalFlows(params);
    const method = params.operation === 'start_execution' ? 'start' : params.operation === 'get_execution' ? 'get' : 'execute';
    const dispatch = workflowBackend[method] ?? workflowBackend.execute;
    if (!dispatch) return executeTemporalFlows(params);
    return dispatch.call(workflowBackend, params, (request, options) => executeTemporalFlows(request, { ...options, workflowBackend }), { ...nativeStartServices });
  }

  function withoutPublicationPins(published, draft) {
    if (Array.isArray(published)) return published.map((value, index) => withoutPublicationPins(value, draft?.[index]));
    if (!published || typeof published !== 'object') return published;
    return Object.fromEntries(Object.entries(published)
      .filter(([key]) => published.type !== 'sub-flow' || (key !== 'compiledPlanHash' && !(key === 'flowVersion' && !draft?.flowVersion)))
      .map(([key, value]) => [key, withoutPublicationPins(value, draft?.[key])]));
  }

  async function withDraftState(record, identity) {
    const published = await store.getLatestVersion({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId: record.flowId, includeDefinition: true });
    return { ...record, publishedTriggerKinds: [...new Set((published?.definition?.triggers ?? []).map(trigger => trigger.kind))], hasUnpublishedChanges: Boolean(published && !isDeepStrictEqual(withoutPublicationPins(record.definition, record.definition), withoutPublicationPins(published.definition, record.definition))) };
  }

  async function executeTemporalFlows(params = {}, { nativeFlow = false, acceptNativeDefinition, workflowBackend } = {}) {
    const { operation, identity } = params;
    requireIdentity(identity);
    // Role-gate the DEFINITION-WRITE operations (create / update / delete / publish a version) —
    // the catalog's `structural_admin` privilege domain (#760). Evaluated AFTER requireIdentity and
    // BEFORE any store read/write side effect, so a non-write role performs NOTHING. Execution-
    // lifecycle ops (start/cancel/retry/signal/get/list) and reads are intentionally NOT gated here
    // (they are `data_access`; cancel/retry already enforce cross-tenant run ownership).
    if (DEFINITION_WRITE_OPERATIONS.has(operation)) {
      requireDefinitionWriteRole(identity);
    }
    const flowId = params.flowId;
    switch (operation) {
      case 'create_definition':
        return createDefinition({ identity, flowId, body: params.body ?? {}, correlationId: params.correlationId, nativeFlow });
      case 'list_definitions':
        return { items: await Promise.all((await store.listDefinitions({ tenantId: identity.tenantId, workspaceId: identity.workspaceId })).map(record => withDraftState(record, identity))) };
      case 'list_task_types':
        // Static first-party catalog (FLW-E006 source). Tenant-agnostic data: the descriptors
        // are identical for every workspace, but the route is still identity-gated so only an
        // authenticated console session reaches it. The returned ids are exactly the catalog
        // the validate/publish endpoints enforce against.
        // Where every flow runs natively, offer only what that engine can run.
        return { items: buildTaskTypeCatalog().filter(type => !nativeFlow || NATIVE_TASK_TYPES.includes(type.id)) };
      case 'get_definition':
        return { ...await withDraftState(await getDefinitionOr404({ identity, flowId }), identity), nativeFlow };
      case 'update_definition': {
        await getDefinitionOr404({ identity, flowId });
        const { definitionYaml, definition } = parseDefinitionInput(params.body ?? {});
        // A PATCH that supplies a definition must satisfy the DSL schema too (#625) — otherwise a
        // malformed definition could be smuggled past create-time validation and only fail at
        // runtime. A name-only PATCH (no definition) is unaffected.
        assertWriteDefinitionSchema(definition);
        if (nativeFlow) assertNativeStepsAvailable(definition);
        const changes = {
          ...(params.body?.name !== undefined ? { name: params.body.name } : {}),
          ...(definitionYaml !== null ? { definitionYaml } : {}),
          ...(Object.keys(definition).length > 0 ? { definition, dslApiVersion: definition.apiVersion } : {}),
        };
        const updated = await mutateWithAudit(FLOW_AUDIT_EVENT_TYPES.DEFINITION_UPDATED, identity, flowId, params.correlationId,
          (tx) => tx.updateDefinition({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, changes }));
        return { ...await withDraftState(updated, identity), nativeFlow };
      }
      case 'delete_definition': {
        await getDefinitionOr404({ identity, flowId });
        const users = await publishedFlowUsers({ identity, flowId, store });
        if (users.length) throw Object.assign(clientError(`Flow is used by ${users.map(user => `${user.name} (${user.flowId}@${user.version})`).join(', ')}`, 409, 'FLOW_IN_USE'), { users });
        // Reject the delete while any non-terminal execution still references the flow (spec).
        if (await hasActiveExecutions({ identity, flowId, workflowBackend })) {
          throw clientError('Flow has active executions and cannot be deleted', 409, 'FLOW_HAS_ACTIVE_EXECUTIONS');
        }
        const removed = await mutateWithAudit(FLOW_AUDIT_EVENT_TYPES.DEFINITION_DELETED, identity, flowId, params.correlationId,
          async (tx) => {
            await tx.lockReferences?.(identity);
            const users = await publishedFlowUsers({ identity, flowId, store: tx });
            if (users.length) throw Object.assign(clientError(`Flow is used by ${users.map(user => `${user.name} (${user.flowId}@${user.version})`).join(', ')}`, 409, 'FLOW_IN_USE'), { users });
            return tx.deleteDefinition({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId });
          });
        // Keep triggers intact if the audited deletion rolls back. Remove them before
        // acknowledging a committed deletion so callers do not observe stale triggers.
        if (flowTriggerRegistry) {
          await flowTriggerRegistry.deregisterTriggers(flowId, identity).catch((err) => {
            logger?.error?.('[flow-executor] trigger deregister on delete failed:', err?.message ?? err);
          });
        }
        return removed;
      }
      case 'validate':
        return validateDraft({ identity, flowId, nativeFlow });
      case 'publish_version':
        return publishVersion({ identity, flowId, correlationId: params.correlationId, nativeFlow, acceptNativeDefinition });
      case 'list_versions':
        await getDefinitionOr404({ identity, flowId });
        return { items: await store.listVersions({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId }) };
      case 'get_version': {
        const row = await store.getVersion({
          tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId,
          version: params.version, includeDefinition: true,
        });
        if (!row) throw clientError('Version not found', 404, 'VERSION_NOT_FOUND');
        return row;
      }
      case 'start_execution':
        return startExecution({ identity, flowId, version: params.version, input: params.input });
      case 'webhook_trigger':
        return handleWebhookTrigger({
          identity, triggerId: params.triggerId, rawBody: params.rawBody,
          signatureHeader: params.signatureHeader, deliveryId: params.deliveryId, payload: params.payload,
        });
      case 'list_executions':
        return listExecutions({ identity, flowId, status: params.status, clientQuery: [params.query, params.triggerType ? `triggerType = '${['manual','cron','webhook','platform_event'].includes(params.triggerType) ? params.triggerType : 'unknown'}'` : ''].filter(Boolean).join(' AND ') });
      case 'get_execution':
        return getExecution({ identity, flowId, executionId: params.executionId });
      case 'cancel_execution':
        return cancelExecution({ identity, flowId, executionId: params.executionId });
      case 'retry_execution':
        return retryExecution({ identity, flowId, executionId: params.executionId });
      case 'send_signal':
        return sendSignal({ identity, flowId, executionId: params.executionId, signalName: params.signalName, payload: params.payload });
      // Schedule management (#680). list_schedules is workspace-scoped (no flowId); the per-flow ops
      // build the schedule id from the verified identity + validated workspace, so a foreign flow
      // resolves to a non-existent id -> 404 SCHEDULE_NOT_FOUND (cross-tenant access is denied
      // without revealing existence).
      case 'list_schedules':
        return listSchedules({ identity });
      case 'preview_schedule': {
        if (!await store.getDefinition({ tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId })) throw clientError('Flow not found', 404, 'FLOW_NOT_FOUND');
        try { new Intl.DateTimeFormat('en', { timeZone: params.timezone ?? 'UTC' }); } catch { throw Object.assign(clientError('Choose a valid time zone', 422, 'INVALID_TIMEZONE'), { errors: [{ path: 'timezone', message: 'Choose a valid time zone' }] }); }
        let at = now();
        const nextActionTimes = [];
        try { for (let i = 0; i < 5; i++) { at = nextFlowCron(params.schedule, params.timezone ?? 'UTC', at); nextActionTimes.push(new Date(at).toISOString()); } } catch { throw Object.assign(clientError('Enter a valid cron expression', 422, 'INVALID_CRON'), { errors: [{ path: 'schedule', message: 'Enter a valid cron expression' }] }); }
        return { nextActionTimes };
      }
      case 'get_schedule':
        return getSchedule({ identity, flowId });
      case 'pause_schedule':
        return pauseSchedule({ identity, flowId });
      case 'resume_schedule':
        return resumeSchedule({ identity, flowId });
      case 'trigger_schedule':
        return triggerSchedule({ identity, flowId });
      default:
        throw clientError(`Unknown flows operation: ${operation}`, 400, 'UNKNOWN_OPERATION');
    }
  }

  async function ensureSchema() {
    await store.ensureSchema?.();
    await flowTriggerRegistry?.store?.ensureSchema?.();
  }

  async function close() {
    await temporal.close();
    await flowTriggerRegistry?.close?.();
  }

  // Attach the trigger registry after construction (breaks the executor<->registry cycle: the
  // registry's consumer needs startTriggeredExecution, which lives on this executor).
  function setTriggerRegistry(registry) {
    flowTriggerRegistry = registry;
  }

  return {
    executeFlows,
    prepareWebhookStart: (params, backend) => backend.prepareWebhookStart(params, nativeStartServices),
    acceptWebhookStart: async (prepared, receipt, backend) => {
      await backend.acceptWebhookStart(prepared, receipt, nativeStartServices);
      const acceptedAt = new Date(now()).toISOString();
      try {
        receipt.startedAt ??= prepared.backend === 'temporal' ? (await (await temporal.getClient()).workflow.getHandle(receipt.executionId ?? prepared.workflowId ?? buildWorkflowId(prepared.identity.tenantId, prepared.identity.workspaceId, prepared.flowId, prepared.workflowIdOverride)).describe()).startTime.toISOString() : await backend.confirmedStartTime(prepared, receipt);
      } catch (error) { logger.error?.('[flow-starts] Could not read engine start time', error.message); }
      receipt.startedAt ??= acceptedAt;
    },
    prepareEventStart: (params, backend) => backend.prepareEventStart(params, nativeStartServices),
    acceptEventStart: async (prepared, receipt, backend) => {
      await backend.acceptEventStart(prepared, receipt, nativeStartServices);
      const acceptedAt = new Date(now()).toISOString();
      try {
        receipt.startedAt ??= prepared.backend === 'temporal' ? (await (await temporal.getClient()).workflow.getHandle(receipt.executionId ?? prepared.workflowId ?? buildWorkflowId(prepared.identity.tenantId, prepared.identity.workspaceId, prepared.flowId, prepared.workflowIdOverride)).describe()).startTime.toISOString() : await backend.confirmedStartTime(prepared, receipt);
      } catch (error) { logger.error?.('[flow-starts] Could not read engine start time', error.message); }
      receipt.startedAt ??= acceptedAt;
    },
    prepareScheduledStart: (params, backend) => backend.prepareScheduledStart(params, nativeStartServices),
    acceptScheduledStart: (prepared, receipt, backend) => backend.acceptScheduledStart(prepared, receipt, nativeStartServices),
    ensureSchema,
    close,
    store,
    setTriggerRegistry,
    // Exposed so an injected registry's platform-event consumer can start executions through the
    // SAME path as a manual start (triggerType stamping + execution-token minting + audit).
    startTriggeredExecution,
    FLOW_VALIDATION_ERROR_CODES,
  };
}

export { WORKFLOW_TYPE, APPROVAL_SIGNAL, HUMAN_APPROVAL_ALIAS };
