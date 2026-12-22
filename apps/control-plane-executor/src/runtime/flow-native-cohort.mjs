import { translateNativeDefinition } from './native-flow-definition.mjs';
import { readFileSync } from 'node:fs';

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

// Only executor-owned callers may supply identity; selectors never use request-body scope.
export function createNativeCohort({ pool, definitions, acceptDefinition } = {}) {
  let history = [];
  const active = async () => pool
    ? (await pool.query('SELECT record FROM flow_native_cohort_versions ORDER BY version DESC LIMIT 1')).rows[0]?.record
    : structuredClone(history.at(-1));
  return {
    async ensureSchema() {
      if (pool) await pool.query(readFileSync(new URL('../migrations/002-flow-native-cohort.sql', import.meta.url), 'utf8'));
    },
    async resolve(identity, flowId) {
      const record = await active();
      const entry = record?.entries.find(row => row.tenantId === identity.tenantId && row.workspaceId === identity.workspaceId && row.flowId === flowId);
      return entry && { ...entry, cohortVersion: record.version };
    },
    async publish({ identity, entries, reason, priorVersion, reportRefusals = false }) {
      if (!identity?.platformCaller || !identity.actorId || !identity.tenantId || !identity.workspaceId) throw fail(403, 'FORBIDDEN', 'A verified platform operator with a tenant and workspace is required');
      if (!reason?.trim() || !Array.isArray(entries) || !Number.isInteger(priorVersion) || priorVersion < 0) throw fail(400, 'INVALID_COHORT', 'Entries, reason and priorVersion are required');
      const accepted = [];
      const report = [];
      const seen = new Set();
      for (const entry of entries) {
        if (typeof entry.flowId !== 'string' || !entry.flowId || !Number.isInteger(entry.version) || entry.version < 1 || seen.has(entry.flowId)) throw fail(400, 'INVALID_COHORT', 'Each flow must have a unique published version');
        seen.add(entry.flowId);
        const scope = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId: entry.flowId };
        const published = await definitions.getVersion({ ...scope, version: entry.version, includeDefinition: true });
        if (!published) throw fail(404, 'VERSION_NOT_FOUND', 'Published flow version not found');
        let plan;
        try {
          const body = { ...scope, version: entry.version, definition: published.definition };
          // Reject unsupported semantics before calling any publication adapter.
          translateNativeDefinition(body);
          plan = await acceptDefinition(identity, body);
        } catch (error) {
          if (!reportRefusals || error.code !== 'NATIVE_DEFINITION_REJECTED') throw error;
          report.push({ flowId: entry.flowId, version: entry.version, result: 'refused', reason: error.message });
          continue;
        }
        if (!/^sha256:[a-f0-9]{64}$/.test(plan?.compiledPlanHash ?? '')) throw fail(502, 'INVALID_NATIVE_PLAN', 'Definition API returned an invalid compiled plan');
        report.push({ flowId: entry.flowId, version: entry.version, result: 'accepted' });
        accepted.push({ ...scope, version: entry.version, flowRef: plan.flowRef ?? entry.flowId, compiledPlanHash: plan.compiledPlanHash });
      }
      const client = pool && await pool.connect();
      try {
        if (client) {
          await client.query('BEGIN');
          await client.query("SELECT pg_advisory_xact_lock(hashtext('flow_native_cohort_versions'))");
        }
        const previous = client ? (await client.query('SELECT record FROM flow_native_cohort_versions ORDER BY version DESC LIMIT 1')).rows[0]?.record : history.at(-1);
        if ((previous?.version ?? 0) !== priorVersion) throw fail(409, 'COHORT_VERSION_CONFLICT', 'Active cohort version changed');
        const retained = (previous?.entries ?? []).filter(row => row.tenantId !== identity.tenantId || row.workspaceId !== identity.workspaceId);
        const record = { version: priorVersion + 1, priorVersion, actor: identity.actorId, reason, tenantId: identity.tenantId, workspaceId: identity.workspaceId, createdAt: new Date().toISOString(), entries: [...retained, ...accepted] };
        if (client) {
          await client.query('INSERT INTO flow_native_cohort_versions (version, record) VALUES ($1,$2)', [record.version, record]);
          await client.query('COMMIT');
        } else history = [...history, structuredClone(record)];
        return reportRefusals ? { ...record, report } : record;
      } catch (error) {
        if (client) await client.query('ROLLBACK');
        throw error;
      } finally { client?.release(); }
    },
    active,
  };
}
