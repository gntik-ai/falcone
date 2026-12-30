import { createOperationalMetrics, createMetricRefresh, createMetricsReader } from '../../../../packages/observability/operational-metrics.mjs';
// Zero-dependency Prometheus metrics registry (add-falcone-metrics-scrape-and-dashboards, #499).
//
// In-process counters + a latency histogram for HTTP requests, rendered in the Prometheus text
// exposition format at GET /metrics. HTTP labels come only from the server's static route
// templates or fixed sentinels. No external dependencies.

const requestsTotal = new Map();   // "method|route|status" -> count
const durationByRoute = new Map(); // "method|route" -> { buckets:number[], sum, count }
const mcpDependencyEvents = new Map(); // "operation|outcome|mode|state|reason" -> count
let flowAuditBacklog = { pending: 0, failed: 0 };
let flowAuditRelayLastSuccessSeconds = 0;

export function setFlowAuditBacklog({ pending, failed }) {
  flowAuditBacklog = { pending: Number(pending) || 0, failed: Number(failed) || 0 };
}
export function recordFlowAuditRelaySuccess() {
  flowAuditRelayLastSuccessSeconds = Math.floor(Date.now() / 1000);
}
const LE = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const startedAtMs = Date.now();

const esc = (v) => String(v ?? '').replace(/[\\"\n]/g, '_');

// Each HTTP Map has at most 16,384 keys, including a reserved global overflow key.
// This allows roughly 191 templates x 8 methods x 10 statuses before aggregation.
const HTTP_METRIC_KEY_CAP = 16_384;
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER']);
const HTTP_ROUTE_SENTINELS = new Set(['unmatched', 'proxied', 'health', 'root', 'overflow']);
let httpRouteTemplates = new Set();

// Configure once from the server-side route table, never from an incoming request.
export function setHttpRouteTemplates(templates) {
  httpRouteTemplates = new Set(templates);
}

// Record one handled request. durationSeconds is the wall-clock handler time.
export function recordHttp({ method = 'GET', route = 'unmatched', status = 0, durationSeconds = 0 }) {
  if (!HTTP_METHODS.has(method)) method = 'OTHER';
  if (!httpRouteTemplates.has(route) && !HTTP_ROUTE_SENTINELS.has(route)) route = 'unmatched';
  let rk = `${method}|${route}|${status}`;
  let dk = `${method}|${route}`;
  // Reserve one slot in BOTH maps. A single global overflow series cannot itself grow
  // with method/status combinations, and counters/histograms retain every observation.
  if ((!requestsTotal.has(rk) && requestsTotal.size >= HTTP_METRIC_KEY_CAP - 1)
      || (!durationByRoute.has(dk) && durationByRoute.size >= HTTP_METRIC_KEY_CAP - 1)) {
    rk = 'OTHER|overflow|0';
    dk = 'OTHER|overflow';
  }
  requestsTotal.set(rk, (requestsTotal.get(rk) ?? 0) + 1);

  let h = durationByRoute.get(dk);
  if (!h) { h = { buckets: new Array(LE.length).fill(0), sum: 0, count: 0 }; durationByRoute.set(dk, h); }
  h.sum += durationSeconds;
  h.count += 1;
  for (let i = 0; i < LE.length; i++) if (durationSeconds <= LE[i]) h.buckets[i] += 1; // cumulative
}

const MCP_OPERATIONS = new Set(['publish', 'activate', 'invoke', 'delete', 'cleanup']);
const MCP_OUTCOMES = new Set(['unavailable', 'deferred', 'recovered', 'failed']);
const KNATIVE_MODES = new Set(['managed', 'external', 'disabled']);
const KNATIVE_STATES = new Set(['ready', 'unverified', 'degraded', 'unavailable', 'disabled']);
const SAFE_REASON = /^[A-Z][A-Z0-9_]{0,63}$/;

// Runtime dependency metrics deliberately exclude tenant/server/correlation identifiers and tool
// inputs. Every label is selected from a fixed enum (reason is the already-bounded Knative reason),
// so an outage cannot create an unbounded Prometheus series set.
export function recordMcpDependency({ operation, outcome, mode, state, reason }) {
  const op = MCP_OPERATIONS.has(operation) ? operation : 'invoke';
  const result = MCP_OUTCOMES.has(outcome) ? outcome : 'failed';
  const runtimeMode = KNATIVE_MODES.has(mode) ? mode : 'disabled';
  const runtimeState = KNATIVE_STATES.has(state) ? state : 'unavailable';
  const boundedReason = SAFE_REASON.test(reason ?? '') ? reason : 'STATUS_UNAVAILABLE';
  const key = `${op}|${result}|${runtimeMode}|${runtimeState}|${boundedReason}`;
  mcpDependencyEvents.set(key, (mcpDependencyEvents.get(key) ?? 0) + 1);
}

// Render the full registry in Prometheus text exposition format.
export function renderMetrics() {
  const out = [];
  out.push('# HELP falcone_flow_audit_outbox_rows Flow audit rows awaiting delivery or exhausted.');
  out.push('# TYPE falcone_flow_audit_outbox_rows gauge');
  out.push(`falcone_flow_audit_outbox_rows{state="pending"} ${flowAuditBacklog.pending}`);
  out.push(`falcone_flow_audit_outbox_rows{state="failed"} ${flowAuditBacklog.failed}`);
  out.push('# HELP falcone_flow_audit_relay_last_success_timestamp_seconds Last successful relay tick as a Unix timestamp; zero before the first success.');
  out.push('# TYPE falcone_flow_audit_relay_last_success_timestamp_seconds gauge');
  out.push(`falcone_flow_audit_relay_last_success_timestamp_seconds ${flowAuditRelayLastSuccessSeconds}`);
  out.push('# HELP falcone_http_requests_total Total HTTP requests handled.');
  out.push('# TYPE falcone_http_requests_total counter');
  for (const [k, v] of requestsTotal) {
    const [method, route, status] = k.split('|');
    out.push(`falcone_http_requests_total{method="${esc(method)}",route="${esc(route)}",status="${esc(status)}"} ${v}`);
  }
  out.push('# HELP falcone_http_request_duration_seconds HTTP request latency in seconds.');
  out.push('# TYPE falcone_http_request_duration_seconds histogram');
  for (const [k, h] of durationByRoute) {
    const [method, route] = k.split('|');
    const lbl = `method="${esc(method)}",route="${esc(route)}"`;
    for (let i = 0; i < LE.length; i++) out.push(`falcone_http_request_duration_seconds_bucket{${lbl},le="${LE[i]}"} ${h.buckets[i]}`);
    out.push(`falcone_http_request_duration_seconds_bucket{${lbl},le="+Inf"} ${h.count}`);
    out.push(`falcone_http_request_duration_seconds_sum{${lbl}} ${h.sum}`);
    out.push(`falcone_http_request_duration_seconds_count{${lbl}} ${h.count}`);
  }
  out.push('# HELP falcone_mcp_knative_dependency_events_total Hosted MCP Knative dependency outcomes.');
  out.push('# TYPE falcone_mcp_knative_dependency_events_total counter');
  for (const [k, v] of mcpDependencyEvents) {
    const [operation, outcome, mode, state, reason] = k.split('|');
    out.push(`falcone_mcp_knative_dependency_events_total{operation="${esc(operation)}",outcome="${esc(outcome)}",mode="${esc(mode)}",state="${esc(state)}",reason="${esc(reason)}"} ${v}`);
  }
  out.push('# HELP falcone_process_uptime_seconds Process uptime in seconds.');
  out.push('# TYPE falcone_process_uptime_seconds gauge');
  out.push(`falcone_process_uptime_seconds ${Math.floor((Date.now() - startedAtMs) / 1000)}`);
  return out.join('\n') + '\n' + renderOperationalMetrics();
}

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const operations = createOperationalMetrics();
const startTypes = ['manual', 'cron', 'webhook', 'platform_event', 'retry', 'other'];
const runsStarted = operations.define('falcone_flow_runs_started_total', 'counter', 'Accepted flow runs.', { start_type: startTypes });
const runsEnded = operations.define('falcone_flow_runs_ended_total', 'counter', 'Terminal flow runs observed by reconciliation.', { result: ['succeeded', 'failed', 'cancelled', 'terminated', 'timed_out', 'other'] });
const startsRejected = operations.define('falcone_flow_starts_rejected_total', 'counter', 'Skipped or refused flow starts.', { start_type: startTypes, reason: ['overlap', 'expired', 'invalid_input', 'quota', 'forbidden', 'unavailable', 'refused', 'paused', 'filtered', 'invalid_event', 'chain_limit', 'other'] });
const activeRuns = operations.define('falcone_flow_runs_active', 'gauge', 'Unfinished recorded native runs.');
const oldestRun = operations.define('falcone_flow_oldest_active_run_age_seconds', 'gauge', 'Age of the oldest unfinished recorded native run.');
const scheduleDelay = operations.define('falcone_flow_scheduled_start_delay_seconds', 'gauge', 'Delay of the last accepted scheduled start from its planned time.');
const engineUp = operations.define('falcone_flow_engine_last_request_success', 'gauge', 'Whether the engine answered the last request.', {}, { initialize: false });
let refreshRunMetrics = () => {};
let oldestStartedAt = null;
export const recordFlowRunStarted = start_type => runsStarted.add({ start_type });
export const recordFlowRunEnded = result => runsEnded.add({ result });
export const recordFlowStartRejected = (start_type, reason) => startsRejected.add({ start_type, reason });
export const recordScheduledStartDelay = seconds => scheduleDelay.set({}, seconds);
export const recordFlowEngineResponse = answered => engineUp.set({}, answered ? 1 : 0);
export function configureFlowRunMetrics(pool, options) {
  const reader = createMetricsReader(pool);
  refreshRunMetrics = createMetricRefresh(
    () => reader.query({ text: `SELECT count(*) AS active, min(metrics_started_at) AS oldest FROM flow_native_runs WHERE finished_at IS NULL AND parent_execution_id IS NULL`, query_timeout: 1000 }),
    ({ rows }) => { activeRuns.set({}, rows[0].active); oldestStartedAt = rows[0].oldest; },
    options,
  );
}
function renderOperationalMetrics() {
  refreshRunMetrics();
  oldestRun.set({}, oldestStartedAt ? (Date.now() - new Date(oldestStartedAt).getTime()) / 1000 : 0);
  return operations.render();
}

// All admission paths use the same bounded reason mapping.
export function flowStartRejectionReason(error) {
  const code = typeof error === 'string' ? error : error?.code;
  return ({ SCHEDULE_RUN_ACTIVE: 'overlap', QUOTA_EXCEEDED: 'quota', INVALID_INPUT: 'invalid_input',
    WORKFLOW_START_FORBIDDEN: 'forbidden', FORBIDDEN: 'forbidden',
    FLOW_CHAIN_LIMIT: 'chain_limit', EVENT_TOO_LARGE: 'invalid_event', INVALID_EVENT_INPUT: 'invalid_event',
    filtered: 'filtered', missed: 'expired', skipped: 'paused',
    WORKFLOW_BACKEND_UNAVAILABLE: 'unavailable' })[code]
    ?? (error?.statusCode >= 500 ? 'unavailable' : 'refused');
}
