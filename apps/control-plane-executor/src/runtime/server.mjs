// Control-plane HTTP service (changes: add-control-plane-executor, add-postgres-ddl-execute,
// add-postgres-data-crud-execute).
//
// The real, runnable control-plane the gateway routes /v1/* to. It trusts the identity
// headers APISIX injects from the verified credential (x-tenant-id / x-workspace-id /
// x-auth-subject / x-actor-roles), matches the request against a small route table, and
// runs it through the executors (which build adapter plans and execute them against the
// workspace database). Wires the Postgres data-row family (CRUD + bulk) and the Postgres
// DDL family (schema/table/column/index); other OpenAPI families plug into the same table.
import { canAccessWorkspace, isPlatformIdentity } from '../../../control-plane/workspace-authz.mjs';
import { can } from '../../../control-plane/model-authz.mjs';
import { MAX_HOOK_BYTES } from './public-flow-hooks.mjs';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { httpIdempotencyContext, reserveHttpRequest, invalidIdempotencyKeyResponse, isMutationMethod } from '../../../../packages/internal-contracts/src/http-idempotency.mjs';
import { normalizeWorkspaceBinding } from '../../../../packages/internal-contracts/src/workspace-binding.mjs';
import { requestErrorForLog } from '../../../../packages/internal-contracts/src/request-log.mjs';
import { validateFlowRetryRequest } from '../../../../packages/internal-contracts/src/flow-retry-request.mjs';
import { recordHttp, recordMcpDependency, renderMetrics, setHttpRouteTemplates, METRICS_CONTENT_TYPE } from './metrics-registry.mjs';
import { executePostgresData } from './postgres-data-executor.mjs';
import { executePostgresDdl } from './postgres-ddl-executor.mjs';
import { publicErrorCode } from './errors.mjs';
import { requireVectorCapability, mapVectorRouteError, VECTOR_UNAVAILABLE_MESSAGE } from './vector-capability.mjs';
import { handleMcpMessage } from '../mcp-official-server.mjs';
import { BASE_SCOPE } from '../mcp-official-catalog.mjs';
import { mcpConfigStore } from '../mcp-config.mjs';
import { knativeUnavailableResponse } from '../../../../apps/control-plane/knative-runtime.mjs';
import { main as workspaceDocsAction } from '../../../../packages/workspace-docs-service/actions/workspace-docs.mjs';
// Shared write-capable admin role set — the single source of truth for both the API-key
// management gate (here) and the flow-definition write gate (flow-executor.mjs, #760) so they
// cannot drift. This module imports nothing from the runtime → no import cycle.
import { WRITE_CAPABLE_ADMIN_ROLES, hasWriteCapableRole } from './auth-roles.mjs';

// Roles that may change the first-party MCP configuration AND always retain base-scope access so a
// disabled server can be re-enabled (must match SUPERADMIN_ROLES in mcp-official-server.mjs).
const MCP_SUPERADMIN_ROLES = new Set(['superadmin', 'platform_admin']);

const META_QUERY_KEYS = new Set(['select', 'order', 'page[size]', 'page[after]', 'countMode']);

function sendJson(res, statusCode, body, headers = {}) {
  const responseHeaders = { 'Access-Control-Expose-Headers': 'X-Idempotency-Replayed', ...headers };
  delete responseHeaders['content-type'];
  delete responseHeaders['Content-Type'];
  delete responseHeaders['content-length'];
  delete responseHeaders['Content-Length'];
  const payload = body == null ? '' : JSON.stringify(body);
  if (statusCode === 204) {
    res.writeHead(statusCode, responseHeaders);
    res.end();
    return;
  }
  res.writeHead(statusCode, {
    ...responseHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

// Reverse-proxy a request the executor does not itself serve to the control-plane upstream.
// The executor only handles the data-plane + DDL slice; every other path under the data
// prefixes (browse/inventory/management) is served by the legacy control-plane. The request
// stream is piped through untouched (method/path/query/headers/body) and the upstream response
// is streamed back, so this never buffers the body.
//
// SSRF-safe by construction: protocol/host/port are pinned to the operator-configured
// `upstream` (a URL parsed at startup); ONLY the path+query are taken from the request. A
// hostile request-target (absolute- or protocol-relative form, e.g. `//169.254.169.254/…`)
// therefore cannot redirect the proxy off the configured control-plane host.
const PROXY_TIMEOUT_MS = 30000;
function proxyRequest(req, res, upstream, logger) {
  const incoming = new URL(req.url, 'http://upstream.invalid');
  const client = upstream.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: upstream.host };
  delete headers.connection;
  const upstreamReq = client.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: `${incoming.pathname}${incoming.search}`,
      headers,
    },
    (upstreamRes) => {
      // Connection lifetime belongs to this server, not the upstream connection.
      const headers = { ...upstreamRes.headers };
      delete headers.connection;
      delete headers['keep-alive'];
      res.writeHead(upstreamRes.statusCode ?? 502, headers);
      upstreamRes.pipe(res);
    },
  );
  upstreamReq.setTimeout(PROXY_TIMEOUT_MS, () => upstreamReq.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
  upstreamReq.on('error', (err) => {
    logger.error?.('[control-plane] upstream proxy failed:', requestErrorForLog(err, req.url));
    if (!res.headersSent) sendJson(res, 502, { code: 'UPSTREAM_UNAVAILABLE', message: 'Control-plane upstream unavailable' });
    else res.destroy();
  });
  req.pipe(upstreamReq);
}

function parseJsonBody(raw) {
  if (!raw.length) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Body is not valid JSON'), { statusCode: 400, code: 'INVALID_JSON' }); }
}

const BODY_LIMIT_BYTES = 4_000_000;

function readBodyBytes(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let exceeded = false;
    req.on('data', chunk => {
      if (exceeded) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > BODY_LIMIT_BYTES) {
        exceeded = true;
        chunks.length = 0;
        // Drain the remaining body without retaining it so proxies can finish forwarding.
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      if (exceeded) {
        return reject(Object.assign(new Error('BODY_TOO_LARGE'), {
          statusCode: 413, code: 'BODY_TOO_LARGE', limitBytes: BODY_LIMIT_BYTES,
        }));
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  return parseJsonBody(await readBodyBytes(req));
}

// Decode only after collecting the bytes so UTF-8 characters split across chunks stay intact.
// Webhook signatures use this raw body rather than parsed and re-serialized JSON.
async function readRawBody(req) {
  return (await readBodyBytes(req)).toString('utf8');
}

function identityFromHeaders(headers, pathWorkspaceId) {
  // x-auth-scopes is injected by the gateway from the verified token (space- or comma-separated).
  // x-actor-scopes is accepted as a compatibility alias for direct tests/older route config.
  const rawScopes = headers['x-auth-scopes'] || headers['x-actor-scopes'];
  const scopes = typeof rawScopes === 'string'
    ? rawScopes.split(/[ ,]+/).map((s) => s.trim()).filter(Boolean)
    : undefined;
  // x-actor-roles is injected by the gateway from the verified token; surfaced so role-gated handlers
  // (e.g. API-key management) enforce on the trust-header path too (#624). It was declared in the
  // gateway contract but previously never read by the executor.
  const rawRoles = headers['x-actor-roles'];
  const roles = typeof rawRoles === 'string'
    ? rawRoles.split(/[ ,]+/).map((s) => s.trim()).filter(Boolean)
    : undefined;
  const rawWorkspaceIds = headers['x-actor-workspace-ids'] || headers['x-workspace-ids'];
  const binding = normalizeWorkspaceBinding(headers['x-workspace-id'] || undefined, rawWorkspaceIds || undefined);
  const workspaceIds = binding.valid ? binding.plural : [];
  const credentialWorkspaceId = binding.singular;
  return {
    tenantId: headers['x-tenant-id'],
    workspaceId: binding.valid ? credentialWorkspaceId ?? pathWorkspaceId : null,
    ...(!binding.valid ? { invalidWorkspaceBinding: true } : {}),
    // A trusted gateway header is an explicit singular credential binding just like an API key or
    // JWT workspace_id claim. Keeping this distinct from the path fallback prevents a caller whose
    // verified header names workspace B from addressing workspace A through any hosted MCP route.
    ...(credentialWorkspaceId ? { credentialWorkspaceId } : {}),
    actorId: headers['x-auth-subject'],
    ...((['service_account', 'workspace_service_account'].includes(headers['x-actor-type'])
      || Boolean(headers['x-auth-subject']?.startsWith('service-account-'))
      || Boolean(roles?.includes('workspace_service_account'))) ? { serviceAccount: true } : {}),
    roleName: headers['x-pg-role'] || 'falcone_app',
    ...(scopes ? { scopes } : {}),
    ...(roles ? { roles } : {}),
    ...(workspaceIds ? { workspaceIds } : {}),
  };
}

// Extract a presented API key from the request headers (Supabase-style):
//   Authorization: ApiKey flc_... | Authorization: Bearer flc_... | apikey: flc_... | x-api-key: flc_...
function apiKeyFromHeaders(headers) {
  const auth = headers['authorization'];
  if (auth) {
    const m = /^(?:ApiKey|Bearer)\s+(flc_\S+)$/i.exec(auth);
    if (m) return m[1];
  }
  const direct = headers['apikey'] || headers['x-api-key'];
  return typeof direct === 'string' && direct.startsWith('flc_') ? direct : undefined;
}

// Normalize only credentials that the control-plane authentication gate can re-verify. Hosted MCP
// forwards this value through the managed runtime and never derives authority from x-* identity
// headers alone. Direct API-key headers are converted to the control-plane's accepted scheme.
function delegatedAuthorizationFromHeaders(headers) {
  const authorization = headers['authorization'];
  if (typeof authorization === 'string' && /^(?:Bearer|ApiKey)\s+\S+$/i.test(authorization.trim())) {
    return authorization.trim();
  }
  const apiKey = headers['apikey'] || headers['x-api-key'];
  return typeof apiKey === 'string' && apiKey.startsWith('flc_') ? `ApiKey ${apiKey}` : undefined;
}

// Extract a Bearer JWT (NOT an flc_ api-key, which apiKeyFromHeaders handles).
function bearerJwtFromHeaders(headers) {
  const m = /^Bearer\s+(\S+)$/i.exec(headers['authorization'] ?? '');
  if (!m || m[1].startsWith('flc_')) return undefined;
  return m[1];
}

// Resolve identity, in precedence order — each authoritative credential derives the
// tenant/workspace from the credential itself, never from spoofable request headers:
//   1. API key (Supabase-style) → tenant/workspace from the verified key (RLS dbRole).
//   2. Bearer JWT (when a verifier is configured) → identity from verified token claims.
//      This lets admin/user requests authenticate WITHOUT the gateway injecting x-tenant-id,
//      so e.g. API-key issuance works through an OIDC-less gateway (kind standalone).
//   3. Gateway-injected identity headers — ONLY when a mutually-authenticated trust signal
//      is present. The trust signal is one of:
//        a. x-gateway-auth header matches the operator-configured gatewaySharedSecret.
//        b. No gatewaySharedSecret is configured at all (dev/test mode — headers trusted
//           unconditionally; identical to the legacy behaviour before this fix).
//      When a secret IS configured but the header is absent or wrong → 401 fail-closed.
//      This ensures that a client cannot impersonate a tenant by setting x-tenant-id
//      without going through an authenticated gateway, closing the GW-1 exploit.
// A presented-but-invalid key or JWT, or a wrong/absent trust signal, fails closed (401).
async function resolveIdentity(headers, pathWorkspaceId, apiKeyStore, jwtVerifier, queryApiKey, gatewaySharedSecret) {
  // queryApiKey is only supplied for SSE routes: a browser EventSource cannot set headers,
  // so the (low-privilege, read-only) anon key arrives as ?apikey=. Header still wins.
  const key = apiKeyFromHeaders(headers) ?? (typeof queryApiKey === 'string' && queryApiKey.startsWith('flc_') ? queryApiKey : undefined);
  if (key) {
    const resolved = apiKeyStore ? await apiKeyStore.verifyKey(key) : undefined;
    if (resolved) {
      return {
        tenantId: resolved.tenantId,
        workspaceId: resolved.workspaceId,
        // credentialWorkspaceId is the workspace this key is explicitly bound to.
        // It is used by the workspace binding check (path↔credential) and is always
        // set for API keys (a key is always issued for a specific workspace).
        credentialWorkspaceId: resolved.workspaceId,
        actorId: `apikey:${resolved.keyType}`,
        keyId: resolved.keyId,
        roleName: resolved.roleName,
        dbRole: resolved.dbRole, // assumed via SET LOCAL ROLE → RLS enforced for anon keys
        scopes: resolved.scopes,
      };
    }
    return { tenantId: undefined }; // key presented but invalid/unverifiable → 401, fail closed
  }
  const jwt = bearerJwtFromHeaders(headers);
  if (jwt && jwtVerifier) {
    const verified = await jwtVerifier.verify(jwt, pathWorkspaceId).catch(() => undefined);
    return verified ?? { tenantId: undefined, invalidToken: jwt.split('.').length === 3 }; // Fail closed; keep opaque credentials on the legacy error path.
  }
  // No authoritative credential. Fall through to header-based identity ONLY when the
  // gateway trust signal is valid. When gatewaySharedSecret is set (production), the
  // x-gateway-auth header MUST match; an absent/wrong header → 401, fail-closed.
  // When no secret is configured (dev/test), headers are trusted unconditionally
  // (legacy behaviour: the caller is responsible for security at that layer).
  if (gatewaySharedSecret) {
    const presented = headers['x-gateway-auth'];
    if (!presented || presented !== gatewaySharedSecret) {
      return { tenantId: undefined }; // missing or wrong trust signal → 401
    }
  }
  return identityFromHeaders(headers, pathWorkspaceId); // gateway-injected → trust
}

function primaryKeyFromQuery(searchParams) {
  const pk = {};
  for (const [k, v] of searchParams.entries()) if (!META_QUERY_KEYS.has(k)) pk[k] = v;
  return Object.keys(pk).length > 0 ? pk : undefined;
}

function pageFromQuery(searchParams) {
  const size = searchParams.get('page[size]');
  const after = searchParams.get('page[after]');
  if (size == null && after == null) return undefined;
  return { size: size != null ? Number(size) : undefined, after: after ?? undefined };
}

const FILTER_OPERATORS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'like', 'ilike', 'json_path_eq']);

// Coerce a query-string scalar so numeric/boolean comparisons reach Postgres with the right
// type (e.g. age=gte.18 → 18, not "18").
function coerceScalar(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw !== '' && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

// PostgREST-style list filters: each non-meta query param `column=operator.value`
// (e.g. ?status=eq.active&age=gte.18&id=in.(1,2,3)). Bare `column=value` defaults to eq.
function filtersFromQuery(searchParams) {
  const filters = [];
  for (const [k, v] of searchParams.entries()) {
    if (META_QUERY_KEYS.has(k)) continue;
    const m = /^([a-z_]+)\.(.*)$/s.exec(v);
    if (m && FILTER_OPERATORS.has(m[1])) {
      const operator = m[1];
      const rest = m[2];
      const value = operator === 'in'
        ? rest.replace(/^\(|\)$/g, '').split(',').map((entry) => coerceScalar(entry.trim()))
        : coerceScalar(rest);
      filters.push({ columnName: k, operator, value });
    } else {
      filters.push({ columnName: k, operator: 'eq', value: coerceScalar(v) });
    }
  }
  return filters.length > 0 ? filters : undefined;
}

// Parse a JSON value from a query param (e.g. Mongo ?filter={...}); 400 on malformed JSON.
function jsonQueryParam(searchParams, key) {
  const raw = searchParams.get(key);
  if (raw == null || raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`Query parameter ${key} must be valid JSON`), { statusCode: 400, code: 'INVALID_QUERY_JSON' });
  }
}

// Roles permitted to manage API keys (issue/list/rotate/revoke). A non-admin role (e.g.
// tenant_developer) is denied; an API key never manages keys. See requestGate role check (#624).
// This is the shared write-capable admin set (auth-roles.mjs) — the SAME roles the flow-definition
// write gate enforces (#760); aliased here to keep the existing identifier and the gate at L1057
// byte-identical.
const KEY_MGMT_ADMIN_ROLES = WRITE_CAPABLE_ADMIN_ROLES;

// Executor-side data-plane scope requirements (#624), enforced for API-key credentials as
// defense-in-depth when the gateway scope-enforcement plugin is not wired. Mirrors the API-key scope
// vocabulary (api-keys.mjs SCOPES_BY_TYPE): data:write gates data writes, ddl:write gates DDL. These are
// the privilege-escalation paths the bug exposed (a data:read key could write / run DDL). Reads are the
// baseline capability every key carries (data:read) and are not gated here; the POST-but-read vector
// search route is likewise a read. The billable BYOK LLM completion route
// (POST /llm/completions, #640) is also scope-gated here (#662): it spends the workspace's BYOK
// quota, so it requires data:write (the existing billable-write scope) — a data:read-only or
// scopeless/anon key is denied 403 before provider resolution. It is gated by an exact
// `/llm/completions` match so the hyphenated config/usage routes (/llm-provider, /llm-usage) are
// untouched. Routes not covered (events/functions/embedding/flows/mcp/realtime) are not gated by
// this check. The path patterns mirror the prefixes declared in buildRoutes.
const SCOPE_DDL_RE = /^\/v1\/postgres\/databases\/[^/]+\/schemas(?:\/|$)/;
const SCOPE_PG_DATA_RE = /^\/v1\/postgres\/workspaces\/[^/]+\/data\/[^/]+\/schemas\/[^/]+\/tables\/[^/]+/;
const SCOPE_MONGO_DOC_RE = /^\/v1\/mongo\/workspaces\/[^/]+\/data\/[^/]+\/collections\/[^/]+\/documents/;
// Matches ONLY the completion route — NOT /llm-provider or /llm-usage (hyphenated config/usage).
const SCOPE_LLM_COMPLETIONS_RE = /^\/v1\/workspaces\/[^/]+\/llm\/completions(?:\/|$)/;
function requiredDataScope(method, pathname) {
  if (SCOPE_DDL_RE.test(pathname)) return 'ddl:write';
  if (/^\/v1\/workspaces\/[^/]+\/llm-usage\/(?:prices|budget|ledger|summary)$/.test(pathname)) return method === 'GET' ? 'data:read' : 'data:write';
  if (SCOPE_LLM_COMPLETIONS_RE.test(pathname)) return 'data:write'; // BYOK completions and batches (#662, #945)
  if (SCOPE_PG_DATA_RE.test(pathname) || SCOPE_MONGO_DOC_RE.test(pathname)) {
    if (method === 'GET') return null; // reads are not scope-gated (every key carries data:read)
    if (method === 'POST' && /\/search$/.test(pathname)) return null; // vector search is a read
    return 'data:write'; // POST/PATCH/PUT/DELETE writes
  }
  return null;
}

// Every non-GET route must declare its write capability. Missing entries fail closed.
// 'read' permits POST queries/validation; 'delegated' retains the named-viewer signal,
// webhook-secret and MCP protocol authorization enforced by those handlers.
export const EXECUTOR_MUTATION_ACTIONS = Object.freeze({
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/pause': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/resume': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}/rotate-secret': 'flow.run',
  'POST /v1/workspaces/{workspaceId}/api-keys': 'structural',
  'POST /v1/workspaces/{workspaceId}/api-keys/{keyId}/rotations': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/api-keys/{keyId}': 'structural',
  'POST /v1/workspaces/{workspaceId}/docs/notes': 'database.write',
  'PUT /v1/workspaces/{workspaceId}/docs/notes/{noteId}': 'database.write',
  'DELETE /v1/workspaces/{workspaceId}/docs/notes/{noteId}': 'database.write',
  'POST /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/rows': 'database.write',
  'POST /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/bulk/insert': 'database.write',
  'PATCH /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/rows/by-primary-key': 'database.write',
  'DELETE /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/rows/by-primary-key': 'database.write',
  'POST /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/search': 'read',
  'POST /v1/postgres/databases/{db}/schemas': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables': 'structural',
  'DELETE /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/columns': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/indexes': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/vector-indexes': 'structural',
  'DELETE /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/vector-indexes/{indexId}': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/policies': 'structural',
  'POST /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}/security': 'structural',
  'POST /v1/mongo/workspaces/{workspaceId}/data/{db}/collections/{collection}/documents': 'database.write',
  'PATCH /v1/mongo/workspaces/{workspaceId}/data/{db}/collections/{collection}/documents/{documentId}': 'database.write',
  'PUT /v1/mongo/workspaces/{workspaceId}/data/{db}/collections/{collection}/documents/{documentId}': 'database.write',
  'DELETE /v1/mongo/workspaces/{workspaceId}/data/{db}/collections/{collection}/documents/{documentId}': 'database.write',
  'POST /v1/events/workspaces/{workspaceId}/topics': 'structural',
  'POST /v1/events/workspaces/{workspaceId}/topics/{topic}/publish': 'structural',
  'POST /v1/functions/workspaces/{workspaceId}/actions': 'function.deploy',
  'POST /v1/functions/workspaces/{workspaceId}/actions/{actionId}/invocations': 'function.invoke',
  'POST /v1/workspaces/{workspaceId}/embedding-providers': 'structural',
  'PUT /v1/workspaces/{workspaceId}/embedding-providers/{connectionId}': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/embedding-providers/{connectionId}': 'structural',
  'PUT /v1/workspaces/{workspaceId}/embedding-provider': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/embedding-provider': 'structural',
  'POST /v1/workspaces/{workspaceId}/llm-providers': 'structural',
  'PUT /v1/workspaces/{workspaceId}/llm-providers/{connectionId}': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/llm-providers/{connectionId}': 'structural',
  'POST /v1/workspaces/{workspaceId}/llm-providers/{connectionId}/models/refresh': 'structural',
  'PUT /v1/workspaces/{workspaceId}/llm-providers/{connectionId}/models': 'structural',
  'PUT /v1/workspaces/{workspaceId}/llm-provider': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/llm-provider': 'structural',
  'PUT /v1/workspaces/{workspaceId}/llm-usage/prices': 'structural',
  'PUT /v1/workspaces/{workspaceId}/llm-usage/budget': 'structural',
  'DELETE /v1/workspaces/{workspaceId}/llm-usage/budget': 'structural',
  'POST /v1/workspaces/{workspaceId}/llm/completions/batches': 'database.write',
  'POST /v1/workspaces/{workspaceId}/llm/completions/batches/{batchId}/cancel': 'database.write',
  'DELETE /v1/workspaces/{workspaceId}/llm/completions/batches/{batchId}': 'database.write',
  'POST /v1/workspaces/{workspaceId}/llm/completions': 'database.write',
  'PUT /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/embedding-mapping': 'structural',
  'DELETE /v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/embedding-mapping': 'structural',
  'POST /v1/flows/workspaces/{workspaceId}/flows': 'structural',
  'PATCH /v1/flows/workspaces/{workspaceId}/flows/{flowId}': 'structural',
  'DELETE /v1/flows/workspaces/{workspaceId}/flows/{flowId}': 'structural',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/validate': 'read',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/versions': 'structural',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/cancellations': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/retries': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/executions/{executionId}/signals/{signalName}': 'delegated',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/pause': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/resume': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/flows/{flowId}/schedule/trigger': 'flow.run',
  'POST /v1/flows/workspaces/{workspaceId}/triggers/webhooks/{triggerId}': 'delegated',
  'POST /v1/mcp/workspaces/{workspaceId}/servers': 'structural',
  'DELETE /v1/mcp/workspaces/{workspaceId}/servers/{serverId}': 'structural',
  'POST /v1/mcp/workspaces/{workspaceId}/servers/{serverId}/curations': 'structural',
  'POST /v1/mcp/workspaces/{workspaceId}/servers/{serverId}/versions': 'structural',
  'POST /v1/mcp/workspaces/{workspaceId}/servers/{serverId}/versions/{version}/approval': 'structural',
  'POST /v1/mcp/workspaces/{workspaceId}/servers/{serverId}/tool-calls': 'delegated',
  'POST /v1/mcp/workspaces/{workspaceId}/servers/{serverId}/rpc': 'delegated',
  'POST /v1/mcp/rpc': 'delegated',
});

export function executorRouteAction(method, template) {
  return method === 'GET' ? 'read' : EXECUTOR_MUTATION_ACTIONS[`${method} ${template}`];
}

const BROAD_STRUCTURAL_ADMIN_ROLES = new Set(['tenant_owner', 'tenant_admin', 'platform_admin', 'superadmin']);
const WORKSPACE_SCOPED_ROLES = new Set(['workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer']);

function hasBroadStructuralAdminRole(roles) {
  return Array.isArray(roles) && roles.some((r) => BROAD_STRUCTURAL_ADMIN_ROLES.has(r));
}

function workspaceScopeDeniesStructuralWrite(identity, workspaceId) {
  if (!workspaceId) return false;
  if (hasBroadStructuralAdminRole(identity?.roles)) return false;
  if (!Array.isArray(identity?.workspaceIds)) {
    // A trusted singular credential binding counts; the workspaceId path fallback does not.
    return Array.isArray(identity?.roles) && identity.roles.some((role) => WORKSPACE_SCOPED_ROLES.has(role))
      && identity.credentialWorkspaceId !== workspaceId;
  }
  return !identity.workspaceIds.includes(workspaceId);
}

function isApiKeyIdentity(identity) {
  return Boolean(identity?.dbRole || String(identity?.actorId ?? '').startsWith('apikey:'));
}

function structuralWriteDenyMessage(identity) {
  if (isApiKeyIdentity(identity)) return 'API keys cannot perform structural writes';
  if (!hasWriteCapableRole(identity?.roles)) return 'Caller role may not perform structural writes';
  return null;
}

function workspaceIdFromPath(pathname) {
  return /\/workspaces\/([^/]+)/.exec(pathname)?.[1];
}

function isHostedMcpWorkspaceRequest(pathname) {
  return /^\/v1\/mcp\/workspaces\/[^/]+\/servers(?:\/|$)/.test(pathname);
}

function isHostedMcpRpcRequest(pathname) {
  return /^\/v1\/mcp\/workspaces\/[^/]+\/servers\/[^/]+\/rpc$/.test(pathname);
}


function headerValue(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function requestBaseUrl(headers = {}) {
  const forwardedProto = headerValue(headers, 'x-forwarded-proto');
  const forwardedHost = headerValue(headers, 'x-forwarded-host');
  const proto = String(forwardedProto ?? 'http').split(',')[0].trim() || 'http';
  const host = String(forwardedHost ?? headerValue(headers, 'host') ?? 'localhost').split(',')[0].trim() || 'localhost';
  return `${proto}://${host}`;
}

function workspaceDocsInternalClient(c, capabilities = {}) {
  const baseUrl = requestBaseUrl(c.headers);
  const tokenEndpoint = process.env.KEYCLOAK_TOKEN_ENDPOINT ?? process.env.OIDC_TOKEN_ENDPOINT ?? null;
  return {
    getApiSurface: async (workspaceId) => ({
      workspaceId,
      baseUrl,
      authMethod: 'bearer_oidc',
      tokenEndpoint,
      scopeHint: 'openid profile'
    }),
    getEffectiveCapabilities: async (workspaceId) => ({
      workspaceId,
      baseUrl,
      capabilities: [
        {
          key: 'postgres-database',
          endpoint: `${baseUrl}/v1/postgres/workspaces/${workspaceId}`
        },
        ...(capabilities.mongoExecutor ? [{
          key: 'mongo-collection',
          endpoint: `${baseUrl}/v1/mongo/workspaces/${workspaceId}`,
          name: 'documents'
        }] : []),
        ...(capabilities.functionsExecutor ? [{
          key: 'serverless-function',
          endpoint: `${baseUrl}/v1/functions/workspaces/${workspaceId}`,
          name: 'actions'
        }] : []),
        ...(capabilities.realtimeExecutor || capabilities.pgRealtimeExecutor ? [{
          key: 'realtime-subscription',
          endpoint: `${baseUrl}/v1/realtime/workspaces/${workspaceId}`,
          realtimeEndpoint: baseUrl.replace(/^http/, 'ws'),
          name: 'changes'
        }] : [])
      ]
    })
  };
}

async function runWorkspaceDocs(workspaceDocsDb, c, capabilities, pathWorkspaceId) {
  if (!workspaceDocsDb?.query) {
    throw Object.assign(new Error('Workspace docs are not enabled'), { statusCode: 501, code: 'WORKSPACE_DOCS_DISABLED' });
  }
  const result = await workspaceDocsAction({
    method: c.method,
    path: c.url.pathname,
    workspaceId: pathWorkspaceId,
    body: c.body ?? {},
    headers: c.headers,
    auth: {
      tenantId: c.identity.tenantId,
      workspaceId: c.identity.workspaceId,
      actorId: c.identity.actorId,
      subject: c.identity.actorId,
      roles: c.identity.roles ?? []
    },
    db: workspaceDocsDb,
    internalClient: workspaceDocsInternalClient(c, capabilities)
  });
  return { status: result.statusCode ?? 200, body: result.body, headers: result.headers ?? {} };
}

// Route table: [method, RegExp(pathname) with capture groups, static metric template, handler, options?].
// Data routes are workspace/data-scoped; DDL routes are database-scoped (workspace via header).
// Classify by scope shape, so new workspace families automatically use the gate.
export function executorRouteScope(template, opts) {
  if (opts?.noAuth) return 'public';
  if (/\/workspaces\/\{workspaceId\}(?:\/|$)/.test(template)) return 'workspace';
  if (template.startsWith('/v1/postgres/databases/')) return 'identity';
  if (template === '/v1/mcp/rpc') return 'tenant';
  return undefined;
}

export function buildRoutes(registry, apiKeyStore, mongoExecutor, eventsExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor, embeddingExecutor, llmExecutor, mappingStore, flowExecutor, flowMonitoringExecutor, mcpEngine, controlPlaneUpstream, mcpSelfBaseUrl, mcpConfig, workspaceDocsDb, knativeRuntime, mcpRuntimeCleaner, publicFlowHooks) {
  const data = '^/v1/postgres/workspaces/([^/]+)/data/([^/]+)/schemas/([^/]+)/tables/([^/]+)';
  const ddl = '^/v1/postgres/databases/([^/]+)/schemas';
  const keys = '^/v1/workspaces/([^/]+)/api-keys';
  const emb = '^/v1/workspaces/([^/]+)/embedding-provider';
  const embr = '^/v1/workspaces/([^/]+)/embedding-providers';
  const wdocs = '^/v1/workspaces/([^/]+)/docs';
  // BYOK LLM completion plane (change: add-llm-agent-flow-task / #640) — sibling of the
  // embedding-provider config under the same workspace prefix. Served by THIS executor (the
  // dedicated APISIX route forwards these subpaths here, like 2003-embedding).
  const llmp = '^/v1/workspaces/([^/]+)/llm-provider';
  const llmpr = '^/v1/workspaces/([^/]+)/llm-providers';
  const llmc = '^/v1/workspaces/([^/]+)/llm/completions';
  const llmu = '^/v1/workspaces/([^/]+)/llm-usage';
  const mdoc = '^/v1/mongo/workspaces/([^/]+)/data/([^/]+)/collections/([^/]+)/documents';
  const evt = '^/v1/events/workspaces/([^/]+)/topics';
  const fn = '^/v1/functions/workspaces/([^/]+)/actions';
  const rt = '^/v1/realtime/workspaces/([^/]+)/data/([^/]+)/collections/([^/]+)/changes';
  const pgrt = '^/v1/realtime/workspaces/([^/]+)/data/([^/]+)/schemas/([^/]+)/tables/([^/]+)/changes';
  // Flows: registered ONLY when a flowExecutor is injected (TEMPORAL_ADDRESS set). When absent,
  // these tuples are omitted and a flows path falls through to 404 / upstream proxy unchanged.
  const fl = '^/v1/flows/workspaces/([^/]+)/flows';
  // Workspace-level schedule collection (change: add-flow-schedule-management-api / #680): lists
  // the cron schedules of the workspace's flows. A sibling of /flows under the same workspace
  // prefix; the per-flow schedule operations nest under `${fl}/{flowId}/schedule...`.
  const fls = '^/v1/flows/workspaces/([^/]+)/schedules';
  // Task-type catalog (palette source for the console flow designer): a sibling of the
  // /flows collection under the same workspace prefix. Static first-party descriptors.
  const flt = '^/v1/flows/workspaces/([^/]+)/task-types';
  // Inbound webhook trigger ingestion (change: add-flows-triggers). HMAC-authenticated, NOT OIDC:
  // the per-trigger secret is the credential. The gateway still injects the workspace's tenant
  // context (x-tenant-id/x-workspace-id) so the secret lookup is tenant-scoped.
  const fwh = '^/v1/flows/workspaces/([^/]+)/triggers/webhooks/([^/]+)';
  // MCP server hosting management API — registered ONLY when an mcpEngine is injected (MCP_ENABLED).
  // The MCP runtime/engine is internal-only; all tenant access goes through these control-plane
  // routes, which derive the tenant from the verified identity exactly like every other route.
  const mcp = '^/v1/mcp/workspaces/([^/]+)/servers';
  // Metric prefixes are static definitions; request captures never enter the label.
  const templates = {
    data: '/v1/postgres/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}',
    ddl: '/v1/postgres/databases/{db}/schemas',
    keys: '/v1/workspaces/{workspaceId}/api-keys',
    emb: '/v1/workspaces/{workspaceId}/embedding-provider',
    embr: '/v1/workspaces/{workspaceId}/embedding-providers',
    wdocs: '/v1/workspaces/{workspaceId}/docs',
    llmp: '/v1/workspaces/{workspaceId}/llm-provider',
    llmpr: '/v1/workspaces/{workspaceId}/llm-providers',
    llmc: '/v1/workspaces/{workspaceId}/llm/completions',
    llmu: '/v1/workspaces/{workspaceId}/llm-usage',
    mdoc: '/v1/mongo/workspaces/{workspaceId}/data/{db}/collections/{collection}/documents',
    evt: '/v1/events/workspaces/{workspaceId}/topics',
    fn: '/v1/functions/workspaces/{workspaceId}/actions',
    rt: '/v1/realtime/workspaces/{workspaceId}/data/{db}/collections/{collection}/changes',
    pgrt: '/v1/realtime/workspaces/{workspaceId}/data/{db}/schemas/{schema}/tables/{table}/changes',
    fl: '/v1/flows/workspaces/{workspaceId}/flows',
    fls: '/v1/flows/workspaces/{workspaceId}/schedules',
    flt: '/v1/flows/workspaces/{workspaceId}/task-types',
    fwh: '/v1/flows/workspaces/{workspaceId}/triggers/webhooks/{triggerId}',
    mcp: '/v1/mcp/workspaces/{workspaceId}/servers',
  };
  const hookRoutes = [];
  if (publicFlowHooks) {
    const hooksPath = '^/v1/flows/workspaces/([^/]+)/flows/([^/]+)/webhooks';
    hookRoutes.push(['GET', new RegExp(`${hooksPath}$`), '/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks',
      async ([, flowId], context) => ({ status: 200, body: await publicFlowHooks.list({ identity: context.identity, flowId }) })]);
    for (const [method, suffix, action] of [['GET', '', 'get'], ['POST', '/pause', 'pause'], ['POST', '/resume', 'resume'], ['POST', '/rotate-secret', 'rotate']]) {
      hookRoutes.push([method, new RegExp(`${hooksPath}/([A-Za-z0-9_-]{1,128})${suffix}$`), `/v1/flows/workspaces/{workspaceId}/flows/{flowId}/webhooks/{hookId}${suffix}`,
        async ([, flowId, hookId], context) => ({ status: 200, body: await publicFlowHooks.manage({ identity: context.identity, flowId, hookId, action }) })]);
    }
  }
  return [
    ...hookRoutes,
    ['GET', /^\/(healthz|readyz)$/, 'health', () => ({ status: 200, body: { status: 'ok' } }), { noAuth: true }],

    // ---- Workspace API keys (issue/list/rotate/revoke) — admin (JWT) identity ----
    ['POST', new RegExp(`${keys}$`), templates.keys, ([w], c) =>
      requireStore(apiKeyStore).issueKey({ tenantId: c.identity.tenantId, workspaceId: w, keyType: c.body.keyType, scopes: c.body.scopes }).then((r) => ({ status: 201, body: r }))],
    ['GET', new RegExp(`${keys}$`), templates.keys, ([w]) =>
      requireStore(apiKeyStore).listKeys(w).then((items) => ({ status: 200, body: { items } }))],
    ['POST', new RegExp(`${keys}/([^/]+)/rotations$`), `${templates.keys}/{keyId}/rotations`, ([w, id], c) =>
      requireStore(apiKeyStore).rotateKey({ id, workspaceId: w }).then((r) => ({ status: 201, body: r }))],
    ['DELETE', new RegExp(`${keys}/([^/]+)$`), `${templates.keys}/{keyId}`, ([w, id]) =>
      requireStore(apiKeyStore).revokeKey({ id, workspaceId: w }).then((r) => ({ status: 200, body: r }))],

    // ---- Workspace documentation (console docs page + custom notes) ----
    // The docs page is a control-plane route, not a data-plane route; keep it in the runtime route
    // table so deployed executor images do not fall through to NO_ROUTE when the gateway forwards
    // /v1/workspaces/{workspaceId}/docs here (#795).
    ['GET', new RegExp(`${wdocs}$`), templates.wdocs, ([w], c) =>
      runWorkspaceDocs(workspaceDocsDb, c, { mongoExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor }, w)],
    ['POST', new RegExp(`${wdocs}/notes$`), `${templates.wdocs}/notes`, ([w], c) =>
      runWorkspaceDocs(workspaceDocsDb, c, { mongoExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor }, w)],
    ['PUT', new RegExp(`${wdocs}/notes/([^/]+)$`), `${templates.wdocs}/notes/{noteId}`, ([w], c) =>
      runWorkspaceDocs(workspaceDocsDb, c, { mongoExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor }, w)],
    ['DELETE', new RegExp(`${wdocs}/notes/([^/]+)$`), `${templates.wdocs}/notes/{noteId}`, ([w], c) =>
      runWorkspaceDocs(workspaceDocsDb, c, { mongoExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor }, w)],

    // ---- Postgres data rows (CRUD + bulk) ----
    ['GET', new RegExp(`${data}/rows$`), `${templates.data}/rows`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'list',
        select: c.url.searchParams.get('select') ?? undefined,
        order: c.url.searchParams.get('order') ?? undefined,
        filters: filtersFromQuery(c.url.searchParams),
        page: pageFromQuery(c.url.searchParams),
        countMode: c.url.searchParams.get('countMode') ?? undefined }, 200)],
    // Insert/bulk-insert/update thread embeddingExecutor + mappingStore so the write-path
    // auto-embed hook fires when a per-collection mapping is configured (no-op otherwise).
    ['POST', new RegExp(`${data}/rows$`), `${templates.data}/rows`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'insert', values: c.body.row ?? c.body.values ?? c.body, embeddingExecutor, mappingStore }, 201)],
    // The public route catalog documents bulk insert at `.../tables/{t}/bulk/insert`; accept both
    // that and the `.../rows/bulk/insert` form so a gateway-proxied catalog path does not 404.
    ['POST', new RegExp(`${data}/(?:rows/)?bulk/insert$`), `${templates.data}/bulk/insert`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'bulk_insert', rows: c.body.rows ?? c.body.items, embeddingExecutor, mappingStore }, 201)],
    ['GET', new RegExp(`${data}/rows/by-primary-key$`), `${templates.data}/rows/by-primary-key`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'get', primaryKey: primaryKeyFromQuery(c.url.searchParams) }, 200)],
    ['PATCH', new RegExp(`${data}/rows/by-primary-key$`), `${templates.data}/rows/by-primary-key`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'update', primaryKey: primaryKeyFromQuery(c.url.searchParams), changes: c.body.changes ?? c.body, embeddingExecutor, mappingStore }, 200)],
    ['DELETE', new RegExp(`${data}/rows/by-primary-key$`), `${templates.data}/rows/by-primary-key`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, { workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'delete', primaryKey: primaryKeyFromQuery(c.url.searchParams) }, 200)],

    // ---- Vector search (KNN over a vector(N) column) ----
    // queryVector OR queryText (in-platform embedding); RLS-scoped under falcone_app.
    ['POST', new RegExp(`${data}/search$`), `${templates.data}/search`, ([w, db, s, t], c) =>
      run(registry, executePostgresData, {
        workspaceId: w, databaseName: db, schemaName: s, tableName: t, identity: c.identity, operation: 'knn_search',
        queryVector: c.body.queryVector, queryText: c.body.queryText, vectorColumn: c.body.vectorColumn,
        metric: c.body.metric, topK: c.body.topK, filter: c.body.filter ?? c.body.filters, select: c.body.select,
        embeddingExecutor, mappingStore,
      }, 200)],

    // ---- Postgres DDL (schema/table/column/index) ----
    ['POST', new RegExp(`${ddl}$`), templates.ddl, ([db], c) =>
      runDdl(registry, 'schema', { databaseName: db, schemaName: c.body.schemaName ?? c.body.name }, c)],
    ['POST', new RegExp(`${ddl}/([^/]+)/tables$`), `${templates.ddl}/{schema}/tables`, ([db, s], c) =>
      runDdl(registry, 'table', { ...c.body, databaseName: db, schemaName: s }, c), { databaseOwnerScoped: true }], // path wins over body
    ['DELETE', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)$`), `${templates.ddl}/{schema}/tables/{table}`, ([db, s, t], c) =>
      runTableDelete(registry, { databaseName: db, schemaName: s, tableName: t }, c), { databaseOwnerScoped: true }],
    ['POST', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/columns$`), `${templates.ddl}/{schema}/tables/{table}/columns`, ([db, s, t], c) =>
      runDdl(registry, 'column', { databaseName: db, schemaName: s, tableName: t, ...c.body }, c)],
    ['POST', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/indexes$`), `${templates.ddl}/{schema}/tables/{table}/indexes`, ([db, s, t], c) =>
      runDdl(registry, 'index', { databaseName: db, schemaName: s, tableName: t, ...c.body }, c)],
    // Vector index management → the same DDL executor (structural index plan with
    // indexMethod hnsw|ivfflat + metric → opclass). Create + delete.
    ['POST', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/vector-indexes$`), `${templates.ddl}/{schema}/tables/{table}/vector-indexes`, ([db, s, t], c) =>
      runDdl(registry, 'index', { databaseName: db, schemaName: s, tableName: t, indexMethod: c.body.indexType ?? c.body.indexMethod ?? 'hnsw', ...c.body }, c, true)],
    ['DELETE', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/vector-indexes/([^/]+)$`), `${templates.ddl}/{schema}/tables/{table}/vector-indexes/{indexId}`, ([db, s, t, idx], c) =>
      runDdlAction(registry, 'index', 'delete', { databaseName: db, schemaName: s, tableName: t, indexName: idx }, c, true)],
    ['POST', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/policies$`), `${templates.ddl}/{schema}/tables/{table}/policies`, ([db, s, t], c) =>
      runDdl(registry, 'policy', { databaseName: db, schemaName: s, tableName: t, ...c.body }, c)],
    ['POST', new RegExp(`${ddl}/([^/]+)/tables/([^/]+)/security$`), `${templates.ddl}/{schema}/tables/{table}/security`, ([db, s, t], c) =>
      runDdl(registry, 'table_security', { databaseName: db, schemaName: s, tableName: t, ...c.body }, c)],

    // ---- MongoDB documents (CRUD) ----
    ['GET', new RegExp(`${mdoc}$`), templates.mdoc, ([w, db, coll], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'list',
        filter: jsonQueryParam(c.url.searchParams, 'filter'),
        sort: jsonQueryParam(c.url.searchParams, 'sort'),
        page: pageFromQuery(c.url.searchParams) }, 200)],
    ['POST', new RegExp(`${mdoc}$`), templates.mdoc, ([w, db, coll], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'insert', payload: { document: c.body.document ?? c.body } }, 201)],
    ['GET', new RegExp(`${mdoc}/([^/]+)$`), `${templates.mdoc}/{documentId}`, ([w, db, coll, id], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'get', documentId: id }, 200)],
    ['PATCH', new RegExp(`${mdoc}/([^/]+)$`), `${templates.mdoc}/{documentId}`, ([w, db, coll, id], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'update', documentId: id, payload: { update: c.body.update ?? c.body } }, 200)],
    ['PUT', new RegExp(`${mdoc}/([^/]+)$`), `${templates.mdoc}/{documentId}`, ([w, db, coll, id], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'replace', documentId: id, payload: { document: c.body.document ?? c.body } }, 200)],
    ['DELETE', new RegExp(`${mdoc}/([^/]+)$`), `${templates.mdoc}/{documentId}`, ([w, db, coll, id], c) =>
      runMongo(mongoExecutor, { workspaceId: w, databaseName: db, collectionName: coll, identity: c.identity, operation: 'delete', documentId: id }, 200)],

    // ---- Events (Kafka): topics + publish + consume (workspace-scoped) ----
    ['GET', new RegExp(`${evt}$`), templates.evt, ([w], c) =>
      runEvents(eventsExecutor, { workspaceId: w, identity: c.identity, operation: 'list_topics' }, 200)],
    ['POST', new RegExp(`${evt}$`), templates.evt, ([w], c) =>
      runEvents(eventsExecutor, { workspaceId: w, identity: c.identity, operation: 'create_topic', topic: c.body.name ?? c.body.topic, payload: c.body }, 201)],
    ['POST', new RegExp(`${evt}/([^/]+)/publish$`), `${templates.evt}/{topic}/publish`, ([w, topic], c) =>
      runEvents(eventsExecutor, { workspaceId: w, identity: c.identity, operation: 'publish', topic, payload: c.body }, 202)],
    ['GET', new RegExp(`${evt}/([^/]+)/messages$`), `${templates.evt}/{topic}/messages`, ([w, topic], c) =>
      runEvents(eventsExecutor, { workspaceId: w, identity: c.identity, operation: 'consume', topic, payload: { maxMessages: Number(c.url.searchParams.get('maxMessages') ?? 10), timeoutMs: Number(c.url.searchParams.get('timeoutMs') ?? 3000) } }, 200)],

    // ---- Functions: deploy / list / get / invoke / activations (workspace-scoped) ----
    ['GET', new RegExp(`${fn}$`), templates.fn, ([w], c) =>
      runFunctions(functionsExecutor, { workspaceId: w, identity: c.identity, operation: 'list' }, 200)],
    ['POST', new RegExp(`${fn}$`), templates.fn, ([w], c) =>
      runFunctions(functionsExecutor, { workspaceId: w, identity: c.identity, operation: 'deploy', name: c.body.name, payload: c.body }, 201)],
    ['GET', new RegExp(`${fn}/([^/]+)$`), `${templates.fn}/{actionId}`, ([w, name], c) =>
      runFunctions(functionsExecutor, { workspaceId: w, identity: c.identity, operation: 'get', name }, 200)],
    ['POST', new RegExp(`${fn}/([^/]+)/invocations$`), `${templates.fn}/{actionId}/invocations`, ([w, name], c) =>
      runFunctions(functionsExecutor, { workspaceId: w, identity: c.identity, operation: 'invoke', name, payload: c.body }, 200)],
    ['GET', new RegExp(`${fn}/([^/]+)/activations$`), `${templates.fn}/{actionId}/activations`, ([w, name], c) =>
      runFunctions(functionsExecutor, { workspaceId: w, identity: c.identity, operation: 'activations', name }, 200)],

    ['GET', new RegExp(`${embr}$`), templates.embr, ([w], c) =>
      runEmbeddingConnection(embeddingExecutor, 'listConnections', [w, c.identity.tenantId])],
    ['POST', new RegExp(`${embr}$`), templates.embr, ([w], c) =>
      runEmbeddingConnection(embeddingExecutor, 'createConnection', [w, { ...c.body, tenantId: c.identity.tenantId }], 201)],
    ['GET', new RegExp(`${embr}/([^/]+)$`), `${templates.embr}/{connectionId}`, ([w, id], c) =>
      runEmbeddingConnection(embeddingExecutor, 'getConnection', [w, id, c.identity.tenantId])],
    ['PUT', new RegExp(`${embr}/([^/]+)$`), `${templates.embr}/{connectionId}`, ([w, id], c) =>
      runEmbeddingConnection(embeddingExecutor, 'replaceConnection', [w, id, { ...c.body, tenantId: c.identity.tenantId }])],
    ['DELETE', new RegExp(`${embr}/([^/]+)$`), `${templates.embr}/{connectionId}`, ([w, id], c) =>
      runEmbeddingConnection(embeddingExecutor, 'deleteConnection', [w, id, c.identity.tenantId])],

    // ---- Embedding provider (workspace-scoped): set / remove (structural admin) ----
    // The verified identity's tenantId is injected so the Postgres-backed store keys the
    // record by (tenant_id, workspace_id) — never trusting a tenantId in the request body.
    ['PUT', new RegExp(`${emb}$`), templates.emb, ([w], c) =>
      runEmbeddingProvider(embeddingExecutor, 'set', { workspaceId: w, tenantId: c.identity.tenantId, config: c.body }, 200)],
    ['GET', new RegExp(`${emb}$`), templates.emb, ([w], c) =>
      runEmbeddingProvider(embeddingExecutor, 'get', { workspaceId: w, tenantId: c.identity.tenantId }, 200)],
    ['DELETE', new RegExp(`${emb}$`), templates.emb, ([w], c) =>
      runEmbeddingProvider(embeddingExecutor, 'remove', { workspaceId: w, tenantId: c.identity.tenantId }, 200)],

    // ---- BYOK LLM provider config + completion + usage (workspace-scoped) — change #640 ----
    // The verified identity's tenantId is injected so the store keys the record by
    // (tenant_id, workspace_id) and usage is metered per tenant — never trusting a body tenantId.
    ['GET', new RegExp(`${llmpr}$`), templates.llmpr, ([w], c) =>
      runLlmConnection(llmExecutor, 'listConnections', [w, c.identity.tenantId])],
    ['POST', new RegExp(`${llmpr}$`), templates.llmpr, ([w], c) =>
      runLlmConnection(llmExecutor, 'createConnection', [w, { ...c.body, tenantId: c.identity.tenantId }], 201)],
    ['GET', new RegExp(`${llmpr}/([^/]+)$`), `${templates.llmpr}/{connectionId}`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'getConnection', [w, id, c.identity.tenantId])],
    ['PUT', new RegExp(`${llmpr}/([^/]+)$`), `${templates.llmpr}/{connectionId}`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'replaceConnection', [w, id, { ...c.body, tenantId: c.identity.tenantId }])],
    ['DELETE', new RegExp(`${llmpr}/([^/]+)$`), `${templates.llmpr}/{connectionId}`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'deleteConnection', [w, id, c.identity.tenantId])],
    ['POST', new RegExp(`${llmpr}/([^/]+)/models/refresh$`), `${templates.llmpr}/{connectionId}/models/refresh`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'refreshModels', [w, id, c.identity.tenantId])],
    ['PUT', new RegExp(`${llmpr}/([^/]+)/models$`), `${templates.llmpr}/{connectionId}/models`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'replaceModels', [w, id, { ...c.body, tenantId: c.identity.tenantId }])],
    ['GET', new RegExp(`${llmpr}/([^/]+)/models$`), `${templates.llmpr}/{connectionId}/models`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'listModels', [w, id, c.identity.tenantId])],
    ['PUT', new RegExp(`${llmp}$`), templates.llmp, ([w], c) =>
      runLlmProvider(llmExecutor, 'set', { workspaceId: w, tenantId: c.identity.tenantId, config: c.body }, 200)],
    ['GET', new RegExp(`${llmp}$`), templates.llmp, ([w], c) =>
      runLlmProvider(llmExecutor, 'get', { workspaceId: w, tenantId: c.identity.tenantId }, 200)],
    ['DELETE', new RegExp(`${llmp}$`), templates.llmp, ([w], c) =>
      runLlmProvider(llmExecutor, 'remove', { workspaceId: w, tenantId: c.identity.tenantId }, 200)],
    ['GET', new RegExp(`${llmu}/prices$`), `${templates.llmu}/prices`, ([w], c) =>
      runLlmConnection(llmExecutor, 'getPrices', [w, llmUsageOptions(c)])],
    ['PUT', new RegExp(`${llmu}/prices$`), `${templates.llmu}/prices`, ([w], c) =>
      runLlmConnection(llmExecutor, 'putPrices', [w, { ...c.body, tenantId: c.identity.tenantId }])],
    ['GET', new RegExp(`${llmu}/budget$`), `${templates.llmu}/budget`, ([w], c) =>
      runLlmConnection(llmExecutor, 'getBudget', [w, llmUsageOptions(c)])],
    ['PUT', new RegExp(`${llmu}/budget$`), `${templates.llmu}/budget`, ([w], c) =>
      runLlmConnection(llmExecutor, 'putBudget', [w, { ...c.body, tenantId: c.identity.tenantId }])],
    ['DELETE', new RegExp(`${llmu}/budget$`), `${templates.llmu}/budget`, ([w], c) =>
      runLlmConnection(llmExecutor, 'deleteBudget', [w, { tenantId: c.identity.tenantId }])],
    ['GET', new RegExp(`${llmu}/ledger$`), `${templates.llmu}/ledger`, ([w], c) =>
      runLlmConnection(llmExecutor, 'getLedger', [w, llmUsageOptions(c)])],
    ['GET', new RegExp(`${llmu}/summary$`), `${templates.llmu}/summary`, ([w], c) =>
      runLlmConnection(llmExecutor, 'getSummary', [w, llmUsageOptions(c)])],
    ['GET', new RegExp(`${llmu}$`), templates.llmu, ([w], c) =>
      runLlmUsage(llmExecutor, { workspaceId: w, tenantId: c.identity.tenantId }, 200)],
    ['POST', new RegExp(`${llmc}/batches$`), `${templates.llmc}/batches`, ([w], c) =>
      runLlmBatchSubmit(llmExecutor, w, c), { ownsIdempotency: true }],
    ['GET', new RegExp(`${llmc}/batches$`), `${templates.llmc}/batches`, ([w], c) =>
      runLlmConnection(llmExecutor, 'listBatches', [w, batchOptions(c)])],
    ['GET', new RegExp(`${llmc}/batches/([^/]+)$`), `${templates.llmc}/batches/{batchId}`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'getBatch', [w, id, batchOptions(c)])],
    ['GET', new RegExp(`${llmc}/batches/([^/]+)/items$`), `${templates.llmc}/batches/{batchId}/items`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'listBatchItems', [w, id, batchOptions(c)])],
    ['POST', new RegExp(`${llmc}/batches/([^/]+)/cancel$`), `${templates.llmc}/batches/{batchId}/cancel`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'cancelBatch', [w, id, { tenantId: c.identity.tenantId }])],
    ['DELETE', new RegExp(`${llmc}/batches/([^/]+)$`), `${templates.llmc}/batches/{batchId}`, ([w, id], c) =>
      runLlmConnection(llmExecutor, 'deleteBatch', [w, id, { tenantId: c.identity.tenantId }])],
    // The completion route OWNS the response so it can stream SSE when `stream:true` and otherwise
    // write a single JSON body. { sse: true } routes the dispatcher to pass (req,res) to the handler.
    ['POST', new RegExp(`${llmc}$`), templates.llmc, ([w], c) =>
      runLlmComplete(llmExecutor, { workspaceId: w, tenantId: c.identity.tenantId }, c), { sse: true }],

    // ---- Per-collection embedding mapping (table-scoped): set / get / remove (structural
    // admin). The verified identity's tenantId is injected so the Postgres-backed store keys
    // the record by (tenant_id, workspace_id, schema, table, target_column) — never trusting a
    // tenantId in the request body.
    ['PUT', new RegExp(`${data}/embedding-mapping$`), `${templates.data}/embedding-mapping`, ([w, db, s, t], c) =>
      runVectorEmbeddingMapping(registry, mappingStore, 'set', { workspaceId: w, tenantId: c.identity.tenantId, schemaName: s, tableName: t, config: c.body }, 200)],
    ['GET', new RegExp(`${data}/embedding-mapping$`), `${templates.data}/embedding-mapping`, ([w, db, s, t], c) =>
      runEmbeddingMapping(mappingStore, 'get', { workspaceId: w, tenantId: c.identity.tenantId, schemaName: s, tableName: t, targetColumn: c.url.searchParams.get('targetColumn') ?? undefined }, 200)],
    ['DELETE', new RegExp(`${data}/embedding-mapping$`), `${templates.data}/embedding-mapping`, ([w, db, s, t], c) =>
      runVectorEmbeddingMapping(registry, mappingStore, 'remove', { workspaceId: w, tenantId: c.identity.tenantId, schemaName: s, tableName: t, targetColumn: c.url.searchParams.get('targetColumn') ?? undefined }, 200)],

    // ---- Realtime: subscribe to tenant-scoped changes (SSE stream) ----
    // Mongo collection change stream:
    ['GET', new RegExp(`${rt}$`), templates.rt, ([w, db, coll], c) =>
      runRealtimeSse(realtimeExecutor, { workspaceId: w, databaseName: db, collectionName: coll }, c), { sse: true }],
    // Postgres table change capture (trigger + LISTEN/NOTIFY):
    ['GET', new RegExp(`${pgrt}$`), templates.pgrt, ([w, db, s, t], c) =>
      runPostgresRealtimeSse(pgRealtimeExecutor, { workspaceId: w, databaseName: db, schemaName: s, tableName: t }, c), { sse: true }],

    // ---- Flows (Temporal-backed authoring + execution) — only when flowExecutor is wired ----
    // Definition management (control class). Identity (tenant/workspace) comes ONLY from
    // resolveIdentity; the workspaceId path segment is the public-surface address, never the
    // tenant authority.
    ...(flowExecutor ? [
      // Task-type catalog — the designer palette source (driven by the activity registry).
      ['GET', new RegExp(`${flt}$`), templates.flt, ([w], c) =>
        runFlows(flowExecutor, { operation: 'list_task_types', identity: c.identity }, 200)],
      ['GET', new RegExp(`${fl}$`), templates.fl, ([w], c) =>
        runFlows(flowExecutor, { operation: 'list_definitions', identity: c.identity }, 200)],
      ['POST', new RegExp(`${fl}$`), templates.fl, ([w], c) =>
        runFlows(flowExecutor, { operation: 'create_definition', identity: c.identity, body: c.body, correlationId: c.headers['x-correlation-id'] }, 201)],
      ['GET', new RegExp(`${fl}/([^/]+)$`), `${templates.fl}/{flowId}`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'get_definition', identity: c.identity, flowId: f }, 200)],
      ['PATCH', new RegExp(`${fl}/([^/]+)$`), `${templates.fl}/{flowId}`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'update_definition', identity: c.identity, flowId: f, body: c.body, correlationId: c.headers['x-correlation-id'] }, 200)],
      ['DELETE', new RegExp(`${fl}/([^/]+)$`), `${templates.fl}/{flowId}`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'delete_definition', identity: c.identity, flowId: f, correlationId: c.headers['x-correlation-id'] }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/validate$`), `${templates.fl}/{flowId}/validate`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'validate', identity: c.identity, flowId: f }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/versions$`), `${templates.fl}/{flowId}/versions`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'publish_version', identity: c.identity, flowId: f, correlationId: c.headers['x-correlation-id'] }, 201)],
      ['GET', new RegExp(`${fl}/([^/]+)/versions$`), `${templates.fl}/{flowId}/versions`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'list_versions', identity: c.identity, flowId: f }, 200)],
      ['GET', new RegExp(`${fl}/([^/]+)/versions/([^/]+)$`), `${templates.fl}/{flowId}/versions/{version}`, ([w, f, v], c) =>
        runFlows(flowExecutor, { operation: 'get_version', identity: c.identity, flowId: f, version: Number(v) }, 200)],

      // Execution lifecycle (data-control class).
      ['POST', new RegExp(`${fl}/([^/]+)/executions$`), `${templates.fl}/{flowId}/executions`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'start_execution', identity: c.identity, flowId: f, version: c.body.version, input: c.body.input }, 201)],
      ['GET', new RegExp(`${fl}/([^/]+)/executions$`), `${templates.fl}/{flowId}/executions`, ([w, f], c) =>
        runFlows(flowExecutor, {
          operation: 'list_executions', identity: c.identity, flowId: f,
          backend: c.url.searchParams.get('backend') ?? undefined,
          triggerType: c.url.searchParams.get('triggerType') ?? undefined,
          startedAfter: c.url.searchParams.get('startedAfter') ?? undefined,
          startedBefore: c.url.searchParams.get('startedBefore') ?? undefined,
          version: c.url.searchParams.get('version') ?? undefined,
          startedBy: c.url.searchParams.get('startedBy') ?? undefined,
          page: pageFromQuery(c.url.searchParams),
          status: c.url.searchParams.get('status') ?? undefined,
          // A client-supplied visibility query/filter is captured but NEVER trusted: the executor
          // strips any tenantId/workspaceId clause and AND-joins its own tenant boundary (D2).
          query: c.url.searchParams.get('query') ?? c.url.searchParams.get('filter') ?? undefined,
        }, 200)],
      ['GET', new RegExp(`${fl}/([^/]+)/executions/([^/]+)$`), `${templates.fl}/{flowId}/executions/{executionId}`, ([w, f, e], c) =>
        runFlows(flowExecutor, { operation: 'get_execution', authorization: c.authorization, identity: c.identity, flowId: f, executionId: decodeURIComponent(e) }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/executions/([^/]+)/cancellations$`), `${templates.fl}/{flowId}/executions/{executionId}/cancellations`, ([w, f, e], c) =>
        runFlows(flowExecutor, { operation: 'cancel_execution', identity: c.identity, flowId: f, executionId: decodeURIComponent(e) }, 202)],
      ['POST', new RegExp(`${fl}/([^/]+)/executions/([^/]+)/retries$`), `${templates.fl}/{flowId}/executions/{executionId}/retries`, ([w, f, e], c) => {
        if (!validateFlowRetryRequest(c.body)) throw Object.assign(new Error('Invalid continuation options'), { statusCode: 400, code: 'INVALID_WORKFLOW_REQUEST' });
        return runFlows(flowExecutor, { operation: 'retry_execution', identity: c.identity, flowId: f, executionId: decodeURIComponent(e), ...c.body }, 201);
      }],
      ['POST', new RegExp(`${fl}/([^/]+)/executions/([^/]+)/signals/([^/]+)$`), `${templates.fl}/{flowId}/executions/{executionId}/signals/{signalName}`, ([w, f, e, s], c) =>
        runFlows(flowExecutor, { operation: 'send_signal', authorization: c.authorization, identity: c.identity, flowId: f, executionId: decodeURIComponent(e), signalName: decodeURIComponent(s), payload: c.body }, 202)],

      // ---- Flow schedule management (change: add-flow-schedule-management-api / #680) ----
      // Operate in place on a flow's cron Temporal Schedule (created on publish): list / get /
      // pause / resume / trigger an ad-hoc run, WITHOUT deleting the flow definition. Identity
      // (tenant) comes ONLY from resolveIdentity; the workspaceId path segment is validated to
      // belong to the caller's tenant by the request gate BEFORE the handler runs. The executor
      // builds the schedule id from the verified tenant + validated workspace, so a foreign flowId
      // resolves to a non-existent id -> 404 SCHEDULE_NOT_FOUND (no cross-tenant exposure). The
      // list op filters Temporal's namespace-wide listing by the `{tenant}:{ws}:` id prefix.
      ['GET', new RegExp(`${fls}$`), templates.fls, ([w], c) =>
        runFlows(flowExecutor, { operation: 'list_schedules', identity: c.identity }, 200)],
      ['GET', new RegExp(`${fl}/([^/]+)/schedule$`), `${templates.fl}/{flowId}/schedule`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: c.url.searchParams.has('previewCron') ? 'preview_schedule' : 'get_schedule', identity: c.identity, flowId: f, schedule: c.url.searchParams.get('previewCron'), timezone: c.url.searchParams.get('timezone') }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/schedule/pause$`), `${templates.fl}/{flowId}/schedule/pause`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'pause_schedule', identity: c.identity, flowId: f }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/schedule/resume$`), `${templates.fl}/{flowId}/schedule/resume`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'resume_schedule', identity: c.identity, flowId: f }, 200)],
      ['POST', new RegExp(`${fl}/([^/]+)/schedule/trigger$`), `${templates.fl}/{flowId}/schedule/trigger`, ([w, f], c) =>
        runFlows(flowExecutor, { operation: 'trigger_schedule', identity: c.identity, flowId: f }, 202)],

      // ---- Inbound webhook trigger ingestion (HMAC-authenticated) ----
      // The handler verifies the per-trigger HMAC over the RAW body BEFORE any Temporal call; an
      // invalid/missing signature is 401 (no run started). A valid signature starts the bound flow
      // (202); a replayed delivery id is an idempotent 202 (no second run). { webhook:true } makes
      // the dispatcher read the raw body + signature/delivery headers instead of the JSON path.
      ['POST', new RegExp(`${fwh}$`), templates.fwh, ([w, t], c) =>
        runFlows(flowExecutor, {
          operation: 'webhook_trigger', identity: c.identity, triggerId: decodeURIComponent(t),
          rawBody: c.rawBody, signatureHeader: c.signatureHeader, deliveryId: c.deliveryId, payload: c.payload,
        }, 202), { webhook: true }],
    ] : []),

    // ---- Flow execution monitoring (SSE stream) — only when a flowMonitoringExecutor is wired ----
    // Follows a single Temporal execution's history and streams node-status / log-line frames to
    // the console run view. { sse: true } activates ?apikey= query auth (EventSource can't set
    // headers) and the streaming response path. Tenant isolation is enforced fail-closed IN the
    // executor (workflow-id prefix check) BEFORE any history is fetched — see runFlowMonitoringSse.
    // The path mirrors the addressing under /v1/flows/workspaces/{ws}/executions/{executionId}.
    ...(flowMonitoringExecutor ? [
      ['GET', /^\/v1\/flows\/workspaces\/([^/]+)\/executions\/([^/]+)\/events$/, '/v1/flows/workspaces/{workspaceId}/executions/{executionId}/events', ([w, e], c) =>
        runFlowMonitoringSse(flowMonitoringExecutor, { workspaceId: w, executionId: decodeURIComponent(e) }, c), { sse: true }],
    ] : []),

    // ---- MCP server hosting management (create → curate → publish → approve → call → observe) ----
    // Registered only when an mcpEngine is injected (MCP_ENABLED). Tenant/workspace come from the
    // verified identity (resolveIdentity), never from tool arguments; the engine keys all state by
    // identity.tenantId so a cross-tenant read/call/audit resolves to 404 / empty.
    ...(mcpEngine ? [
      ['GET', new RegExp(`${mcp}$`), templates.mcp, ([w], c) =>
        runMcp(mcpEngine, { operation: 'list_servers', identity: c.identity, workspaceId: w }, 200, knativeRuntime, mcpRuntimeCleaner)],
      ['POST', new RegExp(`${mcp}$`), templates.mcp, ([w], c) =>
        runMcp(mcpEngine, { operation: 'create_server', identity: c.identity, workspaceId: w, body: c.body, correlationId: c.headers['x-correlation-id'] }, 202, knativeRuntime, mcpRuntimeCleaner)],
      ['GET', new RegExp(`${mcp}/([^/]+)$`), `${templates.mcp}/{serverId}`, ([w, s], c) =>
        runMcp(mcpEngine, { operation: 'get_server', identity: c.identity, workspaceId: w, serverId: s }, 200, knativeRuntime, mcpRuntimeCleaner)],
      ['DELETE', new RegExp(`${mcp}/([^/]+)$`), `${templates.mcp}/{serverId}`, ([w, s], c) =>
        runMcp(mcpEngine, { operation: 'delete_server', identity: c.identity, workspaceId: w, serverId: s, correlationId: c.headers['x-correlation-id'] }, 200, knativeRuntime, mcpRuntimeCleaner)],
      ['POST', new RegExp(`${mcp}/([^/]+)/curations$`), `${templates.mcp}/{serverId}/curations`, ([w, s], c) =>
        runMcp(mcpEngine, { operation: 'curate_server', identity: c.identity, workspaceId: w, serverId: s, body: c.body }, 200, knativeRuntime, mcpRuntimeCleaner)],
      ['POST', new RegExp(`${mcp}/([^/]+)/versions$`), `${templates.mcp}/{serverId}/versions`, ([w, s], c) =>
        runMcp(mcpEngine, { operation: 'publish_version', identity: c.identity, workspaceId: w, serverId: s, version: c.body.version, body: { ...c.body, correlationId: c.headers['x-correlation-id'] }, correlationId: c.headers['x-correlation-id'] }, 201, knativeRuntime, mcpRuntimeCleaner)],
      ['POST', new RegExp(`${mcp}/([^/]+)/versions/([^/]+)/approval$`), `${templates.mcp}/{serverId}/versions/{version}/approval`, ([w, s, v], c) =>
        runMcp(mcpEngine, { operation: 'approve_version', identity: c.identity, workspaceId: w, serverId: s, version: decodeURIComponent(v), correlationId: c.headers['x-correlation-id'] }, 200, knativeRuntime, mcpRuntimeCleaner)],
      ['POST', new RegExp(`${mcp}/([^/]+)/tool-calls$`), `${templates.mcp}/{serverId}/tool-calls`, ([w, s], c) =>
        runMcp(mcpEngine, {
          operation: 'call_tool', identity: c.identity, workspaceId: w, serverId: s,
          body: c.body, correlationId: c.headers['x-correlation-id'], authorization: c.authorization,
        }, 200, knativeRuntime, mcpRuntimeCleaner)],
      // Standard MCP wire protocol (JSON-RPC 2.0 over HTTP POST) for an external MCP client
      // (add-mcp-jsonrpc-protocol, #608). The request body is the JSON-RPC message; the server is
      // resolved from the credential-derived identity + the URL serverId (cross-tenant → 404 in the
      // engine). Distinct from the REST tool-calls route above; covered by the same gateway
      // /v1/mcp/* route, so no APISIX change is needed.
      ['POST', new RegExp(`${mcp}/([^/]+)/rpc$`), `${templates.mcp}/{serverId}/rpc`, ([w, s], c) =>
        runMcpRpc(mcpEngine, {
          identity: c.identity, workspaceId: w, serverId: s, message: c.body,
          correlationId: c.headers['x-correlation-id'], authorization: c.authorization,
        }, knativeRuntime)],
      ['GET', new RegExp(`${mcp}/([^/]+)/audit$`), `${templates.mcp}/{serverId}/audit`, ([w, s], c) =>
        runMcp(mcpEngine, { operation: 'list_audit', identity: c.identity, workspaceId: w, serverId: s }, 200, knativeRuntime, mcpRuntimeCleaner)],
    ] : []),

    // ---- Platform (first-party) MCP server — JSON-RPC over HTTP (add-platform-mcp-http-route;
    //      completeness add-control-mcp-completeness, #642) ----
    // A single Streamable-HTTP JSON-RPC endpoint that exposes the official Falcone management tools
    // (mcp-official-catalog.mjs) so an MCP client can manage projects/resources. Registered only when
    // a control-plane upstream is configured (so the executor can fall through to it). Tool calls are
    // dispatched against THIS executor's own loopback base (`mcpSelfBaseUrl`): routes the executor
    // serves (api-keys, embedding, flows, mcp-hosting) are handled locally and everything else falls
    // through to the control-plane (server.mjs:proxyRequest) — so EVERY management family is reachable
    // through one path. The tenant is credential-derived (resolveIdentity) — NEVER from tool
    // arguments. Distinct from the workspace MCP-hosting routes (/v1/mcp/workspaces/...).
    ...(controlPlaneUpstream ? [
      ['POST', /^\/v1\/mcp\/rpc$/, '/v1/mcp/rpc', (_groups, c) => runPlatformMcp(c, mcpSelfBaseUrl ?? controlPlaneUpstream, mcpConfig ?? mcpConfigStore)],
    ] : []),
  ];
}

// Platform MCP JSON-RPC dispatcher: hand the request message to the first-party MCP handler with a
// control-plane client bound to the caller's own credential, so every tool call the MCP makes is
// authorized + tenant-scoped exactly as if the caller had hit the API directly. The bearer token is
// forwarded so the served route re-verifies the same identity.
//
// Scopes: the verified identity's scopes plus an auto-granted BASE_SCOPE — reaching this endpoint
// means the caller is an authenticated principal, so the base "may use the MCP server" scope is
// granted when the server is enabled (or always for a superadmin, so a disabled server can be
// re-enabled). Mutating tools still require their explicit mcp:falcone:* scope from the token.
// Always 200 at the HTTP layer — JSON-RPC carries success/errors in the response envelope.
async function runPlatformMcp(c, upstream, config) {
  const scopes = new Set(Array.isArray(c.identity?.scopes) ? c.identity.scopes : []);
  const roles = Array.isArray(c.identity?.roles) ? c.identity.roles : [];
  const isSuperadmin = roles.some((r) => MCP_SUPERADMIN_ROLES.has(r));
  if (config.isServerEnabled() || isSuperadmin) scopes.add(BASE_SCOPE);
  const callFalcone = async (method, path, body) => {
    // SSRF-safe: `upstream` host/port are fixed (this executor's loopback / the control-plane); the
    // path is a first-party catalog template, encodeURIComponent'd per segment in the handler.
    const target = new URL(path, upstream);
    const resp = await fetch(target, {
      method,
      headers: {
        ...(c.authorization ? { authorization: c.authorization } : {}),
        'content-type': 'application/json',
      },
      body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    // Surface the upstream status alongside the body so the MCP tool result is self-describing
    // (a 401/403/404 from the served route reaches the MCP client as content, not a 500).
    return resp.ok ? parsed : { error: { status: resp.status, body: parsed } };
  };
  const result = await handleMcpMessage(c.body, {
    grantedScopes: [...scopes], roles, tenantId: c.identity?.tenantId, callFalcone, config,
  });
  return { status: 200, body: result };
}

// Stream a single Temporal execution's history to the client as Server-Sent Events. Like
// runRealtimeSse it owns the response (no sendJson) and cleans up on client disconnect; it adds
// an `id:` line per frame (Last-Event-ID resume) and a terminal `event: stream-end` frame. The
// fail-closed tenant check lives in the executor's subscribe() and throws BEFORE any history is
// touched: a 403 on a foreign workflow id is propagated as a hard HTTP 403 (no stream opened).
async function runFlowMonitoringSse(flowMonitoringExecutor, target, c) {
  if (!flowMonitoringExecutor) throw Object.assign(new Error('Flow monitoring is not enabled'), { statusCode: 501, code: 'FLOW_MONITORING_DISABLED' });
  const { req, res, identity, logger } = c;
  const lastEventId = req.headers['last-event-id'];
  const controller = new AbortController();
  let started = false;
  let sub;
  let ping;
  const stop = () => { if (ping) clearInterval(ping); controller.abort(); void sub?.close?.(); };
  req.on('close', stop);

  const ensureStarted = () => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // ask proxies (nginx/APISIX) not to buffer the stream
    });
    res.write('retry: 3000\n\n');
    ping = setInterval(() => res.write(': ping\n\n'), 25000);
  };

  try {
    sub = await flowMonitoringExecutor.subscribe({
      ...target,
      identity,
      lastEventId,
      signal: controller.signal,
      onEvent: (event) => {
        // The tenant check passed (subscribe did not throw) → safe to open the stream.
        ensureStarted();
        const idLine = event.id != null ? `id: ${event.id}\n` : '';
        res.write(`event: ${event.type}\n${idLine}data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'stream-end') { stop(); res.end(); }
      },
      onError: () => {
        ensureStarted();
        res.write('event: error\ndata: {"code":"FLOW_MONITORING_STREAM_ERROR"}\n\n');
        stop(); res.end();
      },
    });
    if (sub.ready && !controller.signal.aborted) ensureStarted();
    if (controller.signal.aborted) void sub.close?.();
  } catch (err) {
    // A pre-stream rejection (403 foreign workflow id / 401 identity) must surface as an HTTP
    // status, NOT a 200 stream — the stream was never opened (ensureStarted not called).
    const statusCode = err.statusCode ?? 500;
    if (statusCode >= 500) logger.error?.('[control-plane] request failed:', requestErrorForLog(err, req.url));
    if (!started && !res.headersSent) {
      const payload = JSON.stringify({ code: publicErrorCode(err, 'FLOW_MONITORING_ERROR'), message: statusCode >= 500 ? 'Internal server error' : err.message });
      res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    } else {
      res.write(`event: error\ndata: ${JSON.stringify({ code: publicErrorCode(err, 'FLOW_MONITORING_ERROR') })}\n\n`);
      stop();
      res.end();
    }
  }
}

// Dispatch a flows operation through the flow executor. A FLOW_VALIDATION_FAILED error carries
// a node-scoped `errors` array which is surfaced on the 422 envelope (see the error handler).
async function runFlows(flowExecutor, params, successStatus) {
  if (!flowExecutor) throw Object.assign(new Error('Flows are not enabled'), { statusCode: 501, code: 'FLOWS_DISABLED' });
  const result = await flowExecutor.executeFlows(params);
  return { status: successStatus, body: result };
}

// Dispatch an MCP management operation through the engine. Quota/rate-limit breaches throw with
// { statusCode, code, dimension } — surfaced by the central error handler (which already echoes
// err.dimension on the 429 envelope). Cross-tenant reads surface as 404 (MCP_SERVER_NOT_FOUND).
const MCP_RUNTIME_OPERATION = Object.freeze({ publish_version: 'publish', approve_version: 'activate', call_tool: 'invoke', delete_server: 'delete' });

function mcpRuntimeDependency(runtime) {
  const status = runtime.status();
  return { mode: status.mode, state: status.state, reason: status.reason, ready: runtime.canServeWorkloads(status) };
}

async function recordMcpUnavailable(mcpEngine, params, status, correlationId, operation, action = 'runtime_unavailable', outcome = 'failed') {
  await mcpEngine.executeMcp({
    operation: 'record_dependency_event',
    identity: params.identity,
    workspaceId: params.workspaceId,
    serverId: params.serverId,
    body: { action, outcome, operation, correlationId, runtime: status },
  });
  recordMcpDependency({ operation, outcome: action === 'cleanup_deferred' ? 'deferred' : 'unavailable', ...status });
}

async function runMcp(mcpEngine, params, successStatus, runtime, runtimeCleaner) {
  if (!mcpEngine) throw Object.assign(new Error('MCP hosting is not enabled'), { statusCode: 501, code: 'MCP_DISABLED' });
  const operation = MCP_RUNTIME_OPERATION[params.operation];
  if (operation || params.serverId) await mcpEngine.assertOwnedServer(params);
  const dependency = mcpRuntimeDependency(runtime);
  if (!operation) {
    const result = await mcpEngine.executeMcp({ ...params, runtimeDependency: dependency });
    if (params.operation === 'create_server') {
      const correlationId = params.correlationId ?? randomUUID();
      return { status: 202, body: { acceptedAt: new Date().toISOString(), correlationId, family: 'mcp', requestId: correlationId, resourceId: result.serverId, resourceType: 'mcp_server', status: 'accepted' } };
    }
    return { status: successStatus, body: result };
  }

  // Server ownership is resolved before dependency status so adjacent tenants cannot use an outage
  // to discover that a foreign hosted server exists.
  if (!dependency.ready) {
    const correlationId = params.correlationId ?? randomUUID();
    if (params.operation === 'delete_server') {
      const pending = await mcpEngine.deferServerDeletion({ ...params, correlationId, runtime: dependency });
      recordMcpDependency({ operation: 'delete', outcome: 'deferred', ...dependency });
      return { status: 202, body: pending };
    }
    await recordMcpUnavailable(mcpEngine, params, dependency, correlationId, operation);
    return { status: 503, body: knativeUnavailableResponse(dependency, correlationId) };
  }
  if (params.operation === 'delete_server' && runtimeCleaner?.deleteOwnedRuntimeResources) {
    try {
      await runtimeCleaner.deleteOwnedRuntimeResources({
        tenantId: params.identity.tenantId,
        workspaceId: params.workspaceId,
        resourceId: params.serverId,
        runtimeResourceName: `mcp-${params.serverId}`,
      });
    } catch (cleanupError) {
      // A Kubernetes authorization/transport error, unsafe object identity, replacement conflict,
      // or failed absence verification must never remove the logical owner. Persist the same
      // idempotent obligation used for outage deletion before acknowledging the request as pending.
      const correlationId = params.correlationId ?? randomUUID();
      try {
        const pending = await mcpEngine.deferServerDeletion({
          ...params,
          correlationId,
          runtime: {
            ...dependency,
            reason: cleanupError.code ?? 'MCP_RUNTIME_CLEANUP_UNVERIFIED',
          },
        });
        recordMcpDependency({ operation: 'delete', outcome: 'deferred', ...dependency });
        return { status: 202, body: pending };
      } catch (storageError) {
        cleanupError.cause = storageError;
        throw cleanupError;
      }
    }
  }
  const result = await mcpEngine.executeMcp(params);
  if (params.operation === 'call_tool') return { status: successStatus, body: { content: result.content ?? [], isError: result.result?.isError === true } };
  if (params.operation === 'create_server') {
    const correlationId = params.correlationId ?? randomUUID();
    return { status: 202, body: {
      acceptedAt: new Date().toISOString(), correlationId,
      family: 'mcp', requestId: correlationId, resourceId: result.serverId,
      resourceType: 'mcp_server', status: 'accepted',
    } };
  }
  return { status: result?.status === 'deletion_pending' ? 202 : successStatus, body: result };
}

// Hosted-server MCP JSON-RPC dispatcher (add-mcp-jsonrpc-protocol, #608). Always 200 at the HTTP
// layer for a request (id present) — JSON-RPC carries success/errors in the envelope; a notification
// (no id) is acknowledged with 202 and no body. Unauthenticated/cross-tenant access is rejected by
// the dispatch identity gate (401) and the engine's per-tenant server lookup before reaching here.
async function runMcpRpc(mcpEngine, params, runtime) {
  if (!mcpEngine) throw Object.assign(new Error('MCP hosting is not enabled'), { statusCode: 501, code: 'MCP_DISABLED' });
  if (params.identity?.hostedMcpWorkspaceBindingDenied) {
    // Preserve JSON-RPC's HTTP transport semantics while denying the singular workspace mismatch
    // before server lookup, dependency probing, or tool dispatch. The response is tenant-safe and
    // indistinguishable from another unavailable-to-this-principal server.
    if (params.message?.id === undefined || params.message?.id === null) return { status: 202, body: null };
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: params.message.id,
        error: { code: -32001, message: 'No such MCP server for this tenant/workspace.' },
      },
    };
  }
  const result = await mcpEngine.executeMcpRpc({
    ...params,
    beforeDispatch: async () => {
      const dependency = mcpRuntimeDependency(runtime);
      if (dependency.ready) return;
      const correlationId = params.correlationId ?? randomUUID();
      await recordMcpUnavailable(mcpEngine, params, dependency, correlationId, 'invoke');
      throw Object.assign(new Error('Hosted MCP runtime is unavailable.'), {
        rpcCode: -32005,
        rpcMessage: 'Hosted MCP runtime is unavailable.',
        rpcData: {
          code: 'KNATIVE_UNAVAILABLE',
          state: dependency.state,
          reason: dependency.reason,
          correlationId,
        },
      });
    },
  });
  if (result === null || result === undefined) return { status: 202, body: null };
  return { status: 200, body: result };
}

async function runPostgresRealtimeSse(executor, target, c) {
  if (!executor) throw Object.assign(new Error('Realtime is not enabled'), { statusCode: 501, code: 'REALTIME_DISABLED' });
  const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
  if (!identifier.test(target.schemaName) || !identifier.test(target.tableName)) {
    throw Object.assign(new Error('Invalid schema or table identifier'), { statusCode: 400, code: 'INVALID_IDENTIFIER' });
  }
  if (isApiKeyIdentity(c.identity)) {
    if (!c.identity.dbRole) throw Object.assign(new Error('Table SELECT privilege is required'), { statusCode: 403, code: 'FORBIDDEN' });
    const allowed = await c.registry.withWorkspaceClient(target.workspaceId, {
      tenantId: c.identity.tenantId, workspaceId: target.workspaceId,
    }, async (client) => {
      try {
        const result = await client.query('SELECT has_table_privilege($1, $2, $3) AS allowed', [
          c.identity.dbRole, `"${target.schemaName}"."${target.tableName}"`, 'SELECT',
        ]);
        return result.rows[0]?.allowed === true;
      } catch (error) {
        // A missing schema, relation or role cannot grant SELECT. Keep database failures distinct.
        if (error.code === '3F000' || error.code === '42P01' || error.code === '42704') return false;
        throw error;
      }
    });
    if (!allowed) throw Object.assign(new Error('Table SELECT privilege is required'), { statusCode: 403, code: 'FORBIDDEN' });
  }
  return runRealtimeSse(executor, target, c);
}

// Stream a tenant-scoped change stream to the client as Server-Sent Events. The handler
// owns the response (no sendJson); it cleans up the subscription when the client disconnects.
async function runRealtimeSse(realtimeExecutor, target, c) {
  if (!realtimeExecutor) throw Object.assign(new Error('Realtime is not enabled'), { statusCode: 501, code: 'REALTIME_DISABLED' });
  const { req, res, identity } = c;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no', // ask proxies (nginx/APISIX) not to buffer the stream
  });
  res.write('retry: 3000\n\n');
  const controller = new AbortController();
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  let sub;
  const stop = () => { clearInterval(ping); controller.abort(); void sub?.close?.(); };
  req.on('close', stop);
  try {
    sub = await realtimeExecutor.subscribe({
      ...target,
      identity,
      signal: controller.signal,
      onChange: (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
      // Carry the underlying message (not only the code) so a stream failure is diagnosable client-side.
      onError: (err) => res.write(`event: error\ndata: ${JSON.stringify({ code: err?.code ?? 'REALTIME_STREAM_ERROR', message: err?.message ?? 'realtime stream error' })}\n\n`),
    });
    // The client may have already disconnected while we were connecting.
    if (controller.signal.aborted) void sub.close?.();
  } catch (err) {
    res.write(`event: error\ndata: ${JSON.stringify({ code: err.code ?? 'REALTIME_ERROR', message: err.message ?? 'realtime subscription error' })}\n\n`);
    stop();
    res.end();
  }
}

async function runFunctions(functionsExecutor, params, successStatus) {
  if (!functionsExecutor) throw Object.assign(new Error('Functions are not enabled'), { statusCode: 501, code: 'FUNCTIONS_DISABLED' });
  const result = await functionsExecutor.executeFunctions(params);
  return { status: successStatus, body: result };
}

async function runMongo(mongoExecutor, params, successStatus) {
  if (!mongoExecutor) throw Object.assign(new Error('MongoDB is not enabled'), { statusCode: 501, code: 'MONGO_DISABLED' });
  const result = await mongoExecutor.executeMongoData(params);
  return { status: successStatus, body: result };
}

async function runEvents(eventsExecutor, params, successStatus) {
  if (!eventsExecutor) throw Object.assign(new Error('Events are not enabled'), { statusCode: 501, code: 'EVENTS_DISABLED' });
  const result = await eventsExecutor.executeEvents(params);
  return { status: successStatus, body: result };
}

function requireStore(apiKeyStore) {
  if (!apiKeyStore) throw Object.assign(new Error('API keys are not enabled'), { statusCode: 501, code: 'API_KEYS_DISABLED' });
  return apiKeyStore;
}

async function run(registry, fn, params, successStatus) {
  const result = await fn(registry, params);
  return { status: successStatus, body: result };
}

async function runDdl(registry, resourceKind, payload, c, vectorSearch = false) {
  const result = await executePostgresDdl(registry, {
    resourceKind, action: 'create', payload, identity: c.identity, vectorSearch,
    executionMode: c.url.searchParams.get('mode') === 'preview' || payload.dryRun ? 'preview' : 'execute',
  });
  return { status: result.executed === false ? 200 : 201, body: result };
}

async function runDdlAction(registry, resourceKind, action, payload, c, vectorSearch = false) {
  const result = await executePostgresDdl(registry, {
    resourceKind, action, payload, identity: c.identity, vectorSearch,
    executionMode: c.url.searchParams.get('mode') === 'preview' || payload.dryRun ? 'preview' : 'execute',
  });
  return { status: 200, body: result };
}

// The table is already gone when the audit event is written, so a failed write is logged for
// operators and does not turn the completed delete into an error.
async function runTableDelete(registry, target, c) {
  const response = await runDdlAction(registry, 'table', 'delete', target, c);
  if (response.body.executed) {
    try {
      await c.recordAudit?.({
        actionType: 'workspace.postgres.table.delete', actorId: c.identity.actorId,
        tenantId: c.identity.tenantId, workspaceId: c.identity.workspaceId,
        correlationId: headerValue(c.headers, 'x-correlation-id') ?? null, newState: target,
      });
    } catch (error) {
      c.logger.error?.('[control-plane] table delete audit write failed:', error?.code ?? error?.message);
    }
  }
  return response;
}

async function runProviderConnection(executor, method, args, status) {
  const result = await executor[method](...args);
  return { status, body: method === 'listConnections' ? { items: result } : result };
}

async function runEmbeddingConnection(embeddingExecutor, method, args, status = 200) {
  if (!embeddingExecutor) throw Object.assign(new Error('Embedding provider is not enabled'), { statusCode: 501, code: 'EMBEDDING_DISABLED' });
  return runProviderConnection(embeddingExecutor, method, args, status);
}

async function runEmbeddingProvider(embeddingExecutor, action, params, successStatus) {
  if (!embeddingExecutor) throw Object.assign(new Error('Embedding provider is not enabled'), { statusCode: 501, code: 'EMBEDDING_DISABLED' });
  if (action === 'set') {
    // The tenantId comes from the verified identity (never the body); the store keys the
    // record by (tenant_id, workspace_id). The executor's GUARDED deployProvider confines the
    // secretRef to the reserved-prefix allow-list + SSRF-validates the endpoint BEFORE persisting
    // (#659), then the store strips any plaintext apiKey/secret. Falls back to store.deployProvider
    // only for a legacy executor that predates the guarded method.
    const deploy = embeddingExecutor.deployProvider
      ? embeddingExecutor.deployProvider.bind(embeddingExecutor)
      : embeddingExecutor.store.deployProvider.bind(embeddingExecutor.store);
    const result = await deploy(params.workspaceId, { ...(params.config ?? {}), tenantId: params.tenantId });
    return { status: successStatus, body: legacyProvider(result) };
  }
  if (action === 'get') {
    // Read-back of the workspace's provider config, scoped to the verified identity's tenantId so
    // a workspaceId shared across tenants resolves THIS tenant's record only. The stored record
    // carries a `secretRef` ONLY — the plaintext key is never persisted, so GET cannot leak it (#635).
    const record = await embeddingExecutor.store.getProvider(params.workspaceId, params.tenantId);
    if (!record) throw Object.assign(new Error('No embedding provider configured for this workspace'), { statusCode: 404, code: 'EMBEDDING_PROVIDER_NOT_FOUND' });
    return { status: successStatus, body: legacyProvider(record) };
  }
  const result = await embeddingExecutor.store.removeProvider(params.workspaceId, params.tenantId);
  return { status: successStatus, body: result };
}

function llmUsageOptions(c) {
  return { ...Object.fromEntries(['from', 'to', 'groupBy', 'cursor', 'limit'].filter(key => c.url.searchParams.has(key)).map(key => [key, c.url.searchParams.get(key)])), tenantId: c.identity.tenantId };
}
// Batch identity is server-owned, including the generic idempotency principal namespace.
function batchOptions(c) {
  return { tenantId: c.identity.tenantId, ...Object.fromEntries(['limit', 'cursor', 'status'].filter(k => c.url.searchParams.has(k)).map(k => [k, c.url.searchParams.get(k)])) };
}
async function runLlmBatchSubmit(executor, workspaceId, c) {
  if (!executor) throw Object.assign(new Error('LLM provider is not enabled'), { statusCode: 501, code: 'LLM_DISABLED' });
  const subject = c.identity.sub ?? c.identity.actorId;
  return executor.submitBatch(workspaceId, c.body, { tenantId: c.identity.tenantId,
    principal: c.identity.keyId ? `apikey:${c.identity.keyId}` : subject ? `subject:${subject}` : undefined,
    idempotencyKey: c.headers['idempotency-key'] });
}

// LLM config/connection and batch JSON routes share the usual error envelope.
async function runLlmConnection(llmExecutor, method, args, status = 200) {
  if (!llmExecutor) throw Object.assign(new Error('LLM provider is not enabled'), { statusCode: 501, code: 'LLM_DISABLED' });
  return runProviderConnection(llmExecutor, method, args, status);
}

function legacyProvider(record) {
  const { displayName, isDefault, createdAt, ...legacy } = record;
  return legacy;
}

async function runLlmProvider(llmExecutor, action, params, successStatus) {
  if (!llmExecutor) throw Object.assign(new Error('LLM provider is not enabled'), { statusCode: 501, code: 'LLM_DISABLED' });
  if (action === 'set') {
    const result = await llmExecutor.setProvider(params.workspaceId, { ...(params.config ?? {}), tenantId: params.tenantId });
    return { status: successStatus, body: legacyProvider(result) };
  }
  if (action === 'get') {
    const record = await llmExecutor.getProvider(params.workspaceId, params.tenantId);
    if (!record) throw Object.assign(new Error('No LLM provider configured for this workspace'), { statusCode: 404, code: 'LLM_PROVIDER_NOT_FOUND' });
    return { status: successStatus, body: legacyProvider(record) };
  }
  const result = await llmExecutor.removeProvider(params.workspaceId, params.tenantId);
  return { status: successStatus, body: result };
}

// Token-usage rollup, scoped to the verified identity's tenantId so a workspaceId shared across
// tenants reports THIS tenant's usage only (no cross-tenant aggregation).
async function runLlmUsage(llmExecutor, params, successStatus) {
  if (!llmExecutor) throw Object.assign(new Error('LLM provider is not enabled'), { statusCode: 501, code: 'LLM_DISABLED' });
  const rollup = await llmExecutor.getUsage(params.workspaceId, { tenantId: params.tenantId });
  return { status: successStatus, body: rollup };
}

// LLM chat completion. This is an `{ sse: true }` route, so the handler OWNS the response: it
// reads the JSON body itself, then either streams SSE frames (`stream: true`) or writes a single
// JSON body. Errors raised BEFORE the first byte (no provider / disallowed model / unresolved
// secret) surface as HTTP error envelopes; once the stream is open, a late error is emitted as a
// terminal SSE `error` frame (headers are already sent).
async function runLlmComplete(llmExecutor, { workspaceId, tenantId }, c) {
  const { req, res, logger } = c;
  if (!llmExecutor) {
    return sendJson(res, 501, { code: 'LLM_DISABLED', message: 'LLM provider is not enabled' });
  }
  let body;
  try { body = await readJsonBody(req); } catch (err) {
    if (err.code === 'BODY_TOO_LARGE') throw err;
    body = {};
  }
  const request = {
    tenantId,
    connectionId: body.connectionId,
    model: body.model,
    messages: body.messages,
    prompt: body.prompt,
    system: body.system,
    maxTokens: body.maxTokens,
    temperature: body.temperature,
    responseFormat: body.responseFormat,
    promptCache: body.promptCache,
  };

  if (!body.stream) {
    // Non-streaming: a thrown clientError propagates to the dispatcher's catch (headers not yet
    // sent) and becomes a JSON error envelope with the right status + code.
    const result = await llmExecutor.complete(workspaceId, request);
    return sendJson(res, 200, result);
  }

  // Streaming: prime the generator so a pre-stream error surfaces as an HTTP status BEFORE any
  // SSE header is written (mirrors the flow-monitoring SSE handler's ensureStarted discipline).
  const iter = llmExecutor.completeStream(workspaceId, request)[Symbol.asyncIterator]();
  let current;
  try {
    current = await iter.next();
  } catch (err) {
    const statusCode = err.statusCode ?? 500;
    if (statusCode >= 500) logger.error?.('[control-plane] request failed:', requestErrorForLog(err, req.url));
    return sendJson(res, statusCode, { code: publicErrorCode(err, 'LLM_PROVIDER_ERROR'), message: statusCode >= 500 ? 'Internal server error' : err.message });
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  try {
    for (; !current.done; current = await iter.next()) {
      res.write(`data: ${JSON.stringify(current.value)}\n\n`);
    }
  } catch (err) {
    res.write(`data: ${JSON.stringify({ type: 'error', code: err.code ?? 'LLM_PROVIDER_ERROR' })}\n\n`);
  }
  res.end();
}

function requireMappingStore(mappingStore) {
  if (!mappingStore) throw Object.assign(new Error('Embedding mapping is not enabled'), { statusCode: 501, code: 'MAPPING_STORE_DISABLED' });
  return mappingStore;
}

// Resolve the target column for a single-mapping GET/DELETE when none is supplied: a table
// usually has exactly one vector column, so the unqualified resource addresses that mapping.
async function resolveSingleTargetColumn(store, { workspaceId, tenantId, schemaName, tableName, targetColumn }) {
  if (targetColumn) return targetColumn;
  const mappings = await store.getMappings(workspaceId, { tenantId, schemaName, tableName });
  return mappings.length > 0 ? mappings[0].targetColumn : undefined;
}

async function runVectorEmbeddingMapping(registry, mappingStore, action, params, successStatus) {
  requireMappingStore(mappingStore);
  return registry.withAdminClient(params.workspaceId, async (client) => {
    await requireVectorCapability(registry, client);
    try {
      return await runEmbeddingMapping(mappingStore, action, params, successStatus);
    } catch (error) {
      throw mapVectorRouteError(error, true);
    }
  });
}

async function runEmbeddingMapping(mappingStore, action, params, successStatus) {
  const store = requireMappingStore(mappingStore);
  // The tenantId comes from the verified identity (never the body); the store keys the record
  // by (tenant_id, workspace_id, schema, table, target_column).
  if (action === 'set') {
    const cfg = params.config ?? {};
    const result = await store.deployMapping(params.workspaceId, {
      tenantId: params.tenantId,
      schemaName: params.schemaName,
      tableName: params.tableName,
      sourceColumn: cfg.sourceColumn,
      connectionId: cfg.connectionId,
      targetColumn: cfg.targetColumn,
    });
    return { status: successStatus, body: result };
  }
  const targetColumn = await resolveSingleTargetColumn(store, params);
  if (action === 'get') {
    const got = targetColumn
      ? await store.getMapping(params.workspaceId, {
          tenantId: params.tenantId, schemaName: params.schemaName, tableName: params.tableName, targetColumn,
        })
      : null;
    if (!got) throw Object.assign(new Error('Embedding mapping not found'), { statusCode: 404, code: 'MAPPING_NOT_FOUND' });
    return { status: successStatus, body: got };
  }
  // remove
  const result = targetColumn
    ? await store.removeMapping(params.workspaceId, {
        tenantId: params.tenantId, schemaName: params.schemaName, tableName: params.tableName, targetColumn,
      })
    : { removed: false };
  return { status: successStatus, body: result };
}

export function createControlPlaneServer({ publicFlowHooks, registry, apiKeyStore, mongoExecutor, eventsExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor, embeddingExecutor, llmExecutor, mappingStore, flowExecutor, workflowBackend, flowMonitoringExecutor, mcpEngine, controlPlaneUpstream, mcpSelfBaseUrl, mcpConfig = mcpConfigStore, jwtVerifier, gatewaySharedSecret, resolveWorkspaceTenant, resolveDatabaseOwner, workspaceDocsDb, knativeRuntime, mcpRuntimeCleaner, idempotencyPool, recordAudit, logger = console } = {}) {
  if (!registry) throw new TypeError('createControlPlaneServer requires a connection registry');
  if (embeddingExecutor?.store) mappingStore?.bindProviderStore?.(embeddingExecutor.store);
  // Parse + validate the upstream at startup (fail-fast). Host/port are fixed here so the
  // per-request proxy can never be steered to a different host (SSRF).
  const upstream = controlPlaneUpstream ? new URL(controlPlaneUpstream) : undefined;
  // The first-party MCP dispatches tool calls against this executor's own loopback base (so its
  // local routes + the control-plane fallthrough reach every family). Validate it once (SSRF).
  const mcpSelf = mcpSelfBaseUrl ? new URL(mcpSelfBaseUrl).toString() : undefined;
  // Production injects the chart-backed source. The ready fallback preserves direct/unit embedding
  // of this server by callers that do not configure hosted-runtime lifecycle management.
  const hostedRuntime = knativeRuntime ?? {
    status: () => ({ mode: 'external', state: 'ready', reason: 'READY' }),
    canServeWorkloads: () => true,
  };
  // Pass the public server's backend dependency down to the sole flow dispatch seam.
  if (flowExecutor && workflowBackend) {
    const executor = flowExecutor;
    flowExecutor = { ...executor, executeFlows: (params) => executor.executeFlows(params, { workflowBackend }) };
  }
  const routes = buildRoutes(registry, apiKeyStore, mongoExecutor, eventsExecutor, functionsExecutor, realtimeExecutor, pgRealtimeExecutor, embeddingExecutor, llmExecutor, mappingStore, flowExecutor, flowMonitoringExecutor, mcpEngine, controlPlaneUpstream, mcpSelf, mcpConfig, workspaceDocsDb, hostedRuntime, mcpRuntimeCleaner, publicFlowHooks);
  setHttpRouteTemplates([...routes.map(([, , template]) => template), ...(publicFlowHooks ? ['/v1/flow-hooks/{hookId}'] : [])]);
  return http.createServer({
    // Outlive the proxies' 60-second idle timeout to avoid connection reuse races and POST 502s.
    keepAliveTimeout: 75_000,
    headersTimeout: 80_000,
  }, async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    // Prometheus scrape endpoint (no auth) — exposes this process's HTTP metrics (#499).
    if (method === 'GET' && (req.url === '/metrics' || req.url === '/metrics/')) {
      res.writeHead(200, { 'content-type': METRICS_CONTENT_TYPE });
      return res.end(renderMetrics());
    }
    // Record every request on completion (final status, regardless of code path).
    const startNs = process.hrtime.bigint();
    const metric = { method, route: 'unmatched', tenantId: '' };
    res.on('finish', () => recordHttp({ ...metric, status: res.statusCode, durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9 }));
    let idempotency;
    try {
      const url = new URL(req.url, 'http://control-plane.local');
      if (/^\/(?:runs|internal\/runs)(?:\/|$)/.test(url.pathname)) return sendJson(res, 404, { code: 'NO_ROUTE', message: `No route for ${method} ${url.pathname}` });
      // This is the only public Flow route. Resolve its scope exclusively from its stored address.
      const publicHook = /^\/v1\/flow-hooks\/([^/]+)$/.exec(url.pathname);
      if (publicFlowHooks && method === 'POST' && publicHook) {
        metric.route = '/v1/flow-hooks/{hookId}';
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size <= MAX_HOOK_BYTES) chunks.push(chunk);
        }
        const rawBody = size > MAX_HOOK_BYTES ? Buffer.alloc(MAX_HOOK_BYTES + 1) : Buffer.concat(chunks);
        const trustedPeer = gatewaySharedSecret && req.headers['x-gateway-auth'] === gatewaySharedSecret;
        const sourceAddress = trustedPeer && typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'] : req.socket.remoteAddress;
        const result = await publicFlowHooks.deliver({ hookId: publicHook[1], headers: req.headers, rawBody, sourceAddress });
        return sendJson(res, 202, result);
      }
      const match = routes.find(([m, re]) => m === method && re.test(url.pathname));
      if (!match) {
        metric.route = url.pathname === '/' ? 'root' : (upstream ? 'proxied' : 'unmatched');
        // Not part of the executor's data-plane/DDL slice → fall through to the control-plane
        // (browse/inventory/management routes under the same prefixes) when an upstream is set.
        if (upstream) return proxyRequest(req, res, upstream, logger);
        return sendJson(res, 404, { code: 'NO_ROUTE', message: `No route for ${method} ${url.pathname}` });
      }
      const [, re, template, handler, opts] = match;
      metric.route = template;
      const groups = re.exec(url.pathname).slice(1);
      // The gateway requires this header, but direct/internal Flow callers may omit it.
      // Generate a caller-visible ID in that case, and bound supplied IDs before persisting
      // them in the Flow audit outbox.
      if (url.pathname.startsWith('/v1/flows/')) {
        const supplied = req.headers['x-correlation-id'];
        if (supplied !== undefined && (typeof supplied !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(supplied))) {
          return sendJson(res, 400, { code: 'INVALID_CORRELATION_ID', message: 'Invalid X-Correlation-Id header' });
        }
        const correlationId = supplied ?? randomUUID();
        req.headers['x-correlation-id'] = correlationId;
        res.setHeader('x-correlation-id', correlationId);
      }

      // SSE routes accept the anon key via ?apikey= (EventSource can't set headers).
      const queryApiKey = opts?.sse ? url.searchParams.get('apikey') : undefined;
      const identity = await resolveIdentity(req.headers, groups[0], apiKeyStore, jwtVerifier, queryApiKey, gatewaySharedSecret);
      if (!opts?.noAuth && identity.invalidToken) {
        return sendJson(res, 401, { code: 'INVALID_TOKEN', message: 'Invalid token' });
      }
      const workspaceInPath = workspaceIdFromPath(url.pathname);
      let owningTenantId;
      let checkedWorkspaceTenant = false;
      // Only the verifier can mark a trusted platform caller. Scope a tenant-less
      // platform session from the path's workspace record, never a claim or header.
      if (!opts?.noAuth && !identity.tenantId && identity.platformCaller && workspaceInPath && resolveWorkspaceTenant) {
        // An unresolved owner cannot grant a tenant scope, including on lookup failure.
        try { owningTenantId = await resolveWorkspaceTenant(workspaceInPath); } catch { owningTenantId = undefined; }
        checkedWorkspaceTenant = true;
        if (!owningTenantId) {
          return sendJson(res, 404, { code: 'NOT_FOUND', message: 'Workspace not found' });
        }
        identity.tenantId = owningTenantId;
      }
      // Database-scoped table creation (#2326): the workspace comes from the database's owner
      // record, never from the caller. Unknown and foreign databases get the same answer. The
      // caller is checked first, so a refused role or API key never reaches the lookup.
      let databaseWorkspaceId;
      if (opts?.databaseOwnerScoped && resolveDatabaseOwner && (identity.tenantId || identity.platformCaller)) {
        const denied = structuralWriteDenyMessage(identity);
        if (denied) return sendJson(res, 403, { code: 'FORBIDDEN', message: denied });
        const owner = await resolveDatabaseOwner(groups[0]);
        if (!owner || (identity.tenantId && owner.tenantId !== identity.tenantId)) {
          return sendJson(res, 404, { code: 'PG_DATABASE_NOT_FOUND', message: 'Database not found' });
        }
        identity.tenantId = owner.tenantId;
        identity.workspaceId = databaseWorkspaceId = owner.workspaceId;
        // Same binding rule as for a workspace named in the path.
        if (identity.credentialWorkspaceId && identity.credentialWorkspaceId !== databaseWorkspaceId) {
          return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Credential workspace does not match the requested workspace' });
        }
      }
      metric.tenantId = identity.tenantId ?? '';
      if (!opts?.noAuth && !identity.tenantId) {
        return sendJson(res, 401, { code: 'UNAUTHENTICATED', message: 'Missing tenant identity' });
      }
      if (!opts?.noAuth && identity.invalidWorkspaceBinding) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Invalid workspace binding' });
      }
      const tenantAdministrator = !identity.dbRole && !identity.keyId && !identity.serviceAccount
        && !['service_account', 'workspace_service_account'].includes(identity.actorType)
        && !identity.roles?.includes('workspace_service_account')
        && identity.roles?.some(role => ['tenant_owner', 'tenant_admin'].includes(role));
      // Tenant user administrators retain organization scope; ownership is checked below.
      if (tenantAdministrator && workspaceInPath) identity.workspaceId = workspaceInPath;
      const structuralWrite = !opts?.noAuth && executorRouteAction(method, template) === 'structural';
      // Credential workspace binding check: when the authenticated credential explicitly
      // binds a workspace (identity.credentialWorkspaceId is set — from an API key or a JWT
      // with a workspace_id claim), the workspace in the URL path MUST match. A mismatch
      // means the caller is using a credential bound to workspace B to access workspace A's
      // resources — cross-tenant/cross-workspace IDOR — and is rejected with 403 before any
      // handler or executor runs. Credentials without a workspace binding (tenant-only JWTs,
      // gateway-injected identity headers) are not subject to this check. Tenant user
      // administrators retain tenant scope, subject to the ownership check below.
      if (!opts?.noAuth && !tenantAdministrator && identity.credentialWorkspaceId) {
        if (workspaceInPath && workspaceInPath !== identity.credentialWorkspaceId) {
          if (isHostedMcpRpcRequest(url.pathname)) {
            identity.hostedMcpWorkspaceBindingDenied = true;
          } else {
            return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Credential workspace does not match the requested workspace' });
          }
        }
      }
      // Preserve hosted MCP's explicit plural credential binding alongside workspace visibility.
      if (!opts?.noAuth && !tenantAdministrator && workspaceInPath && isHostedMcpWorkspaceRequest(url.pathname)
          && Array.isArray(identity.workspaceIds) && !identity.workspaceIds.includes(workspaceInPath)) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller workspace scope does not include the requested workspace' });
      }
      const workspaceToCheck = workspaceInPath || identity.workspaceId;
      // Workspace-ownership check (fix-executor-apikey-cross-tenant-idor, #517): a caller may only
      // operate on a workspace owned by its own tenant. This closes a cross-tenant IDOR that the
      // credential-binding check above misses — a tenant-only admin JWT (no workspace binding)
      // could mint/manage api-keys and reach the data plane in ANOTHER tenant's workspace. When the
      // path names a workspace whose owning tenant is known and differs from the caller's verified
      // tenant, reject before any handler runs. Non-structural paths with no ownership record are
      // left to RLS (which scopes them to the caller's own tenant), so they are not a cross-tenant
      // exposure; structural writes below reject unknown workspaces before any side effect.
      if (!opts?.noAuth && resolveWorkspaceTenant && identity.tenantId) {
        // Prefer the workspace named in the path; fall back to the credential's
        // workspace for routes that target a workspace's resources WITHOUT a
        // /workspaces/ path segment — notably the DDL routes
        // (/v1/postgres/databases/{db}/schemas...), which resolve their connection
        // from identity.workspaceId. Without this fallback a forged trust-header
        // request (x-workspace-id = a foreign tenant's workspace) could run DDL on
        // that workspace's database (fix-executor-ddl-db-ownership-guard, B3).
        if (workspaceToCheck) {
          if (!checkedWorkspaceTenant) {
            owningTenantId = await resolveWorkspaceTenant(workspaceToCheck);
            checkedWorkspaceTenant = true;
          }
          if (owningTenantId && owningTenantId !== identity.tenantId) {
            return sendJson(res, 403, { code: 'CROSS_TENANT_VIOLATION', message: "Workspace does not belong to the caller's tenant" });
          }
        }
      }
      // Every authenticated workspace handler passes the shared control-plane visibility rule.
      // A path fallback identifies the target; it never grants workspace membership.
      if (!opts?.noAuth) {
        const routeScope = executorRouteScope(template, opts);
        const tenantRoute = routeScope === 'tenant';
        const scope = { tenant_id: owningTenantId ?? identity.tenantId, workspace_id: workspaceToCheck };
        const credential = isApiKeyIdentity(identity) || identity.serviceAccount
          || ['service_account', 'workspace_service_account'].includes(identity.actorType)
          || identity.roles?.includes('workspace_service_account');
        const boundCredential = credential && identity.credentialWorkspaceId === workspaceToCheck;
        const accessIdentity = {
          ...identity,
          // Preserve the executor's existing verified superadmin role authority.
          ...(identity.roles?.includes('superadmin') ? { actorType: 'superadmin' } : {}),
          ...(identity.credentialWorkspaceId && !identity.workspaceIds
            ? { workspaceIds: [identity.credentialWorkspaceId] } : {}),
        };
        const hostedMcpCredentialDenial = credential && identity.hostedMcpWorkspaceBindingDenied;
        const workspaceAccess = credential
          ? hostedMcpCredentialDenial || boundCredential || (Array.isArray(identity.workspaceIds) && identity.workspaceIds.includes(workspaceToCheck))
          : canAccessWorkspace(accessIdentity, scope, ['workspace.read']);
        if (!routeScope || (!tenantRoute && (!workspaceToCheck || !workspaceAccess))) {
          return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller workspace scope does not include the requested workspace' });
        }
        const action = executorRouteAction(method, template);
        if (!action || (action !== 'read' && action !== 'delegated' && action !== 'structural' && !credential
            && !hasBroadStructuralAdminRole(identity.roles)
            && !(['database.write', 'function.deploy', 'function.invoke'].includes(action)
              ? [action, `${action.split('.')[0]}.admin`] : [action])
              .some(requiredAction => can(accessIdentity, requiredAction, {
                tenantId: scope.tenant_id, workspaceId: workspaceToCheck,
              })))) {
          return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller role may not mutate workspace resources' });
        }
        // Approval signals retain their named-viewer policy in the Flow executor. All other
        // lifecycle mutations require the dedicated run capability before dispatch or streaming.
        if (template.startsWith('/v1/flows/') && method !== 'GET' && !opts?.webhook
            && !credential && !isPlatformIdentity(accessIdentity) && !template.includes('/signals/') && !structuralWrite
            && !template.endsWith('/validate')
            && !can(accessIdentity, 'flow.run', { tenantId: scope.tenant_id, workspaceId: workspaceToCheck })) {
          return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller role may not run flows' });
        }
      }
      // Key management must not be performed with an anon/service API key — admin (JWT) only.
      const isKeyMgmt = url.pathname.includes('/api-keys');
      if (isKeyMgmt && identity.dbRole) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: 'API keys cannot manage API keys' });
      }
      // Key management is an admin-role operation (#624). When the caller's roles are KNOWN (verified
      // JWT or gateway-injected x-actor-roles) and contain no admin role, deny — a non-admin (e.g.
      // tenant_developer) cannot mint/manage API keys. The broader structural-write gate below is
      // stricter for executor structural/admin writes: API-key identities and empty-role JWT/header
      // identities must not mutate structural state.
      if (!opts?.noAuth && isKeyMgmt && Array.isArray(identity.roles) && identity.roles.length > 0
          && !identity.roles.some((r) => KEY_MGMT_ADMIN_ROLES.has(r))) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller role may not manage API keys' });
      }
      const structuralDenyMessage = structuralWrite ? structuralWriteDenyMessage(identity) : null;
      if (structuralDenyMessage) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: structuralDenyMessage });
      }
      if (structuralWrite && workspaceScopeDeniesStructuralWrite(identity, workspaceInPath ?? databaseWorkspaceId)) {
        return sendJson(res, 403, { code: 'FORBIDDEN', message: 'Caller workspace scope does not include the requested workspace' });
      }
      if (structuralWrite && resolveWorkspaceTenant && workspaceToCheck && checkedWorkspaceTenant && !owningTenantId) {
        if (SCOPE_DDL_RE.test(url.pathname)) {
          return sendJson(res, 403, { code: 'DDL_TARGET_DB_FORBIDDEN', message: 'DDL requires a provisioned workspace database' });
        }
        return sendJson(res, 404, { code: 'WORKSPACE_NOT_FOUND', message: `workspace ${workspaceToCheck} not found` });
      }
      // API-key scope enforcement (#624): a scoped credential may only perform operations its scopes
      // permit (data:write for writes, ddl:write for DDL). Defense-in-depth for profiles where the gateway
      // scope-enforcement plugin is not wired. Applies ONLY to API-key credentials (identity.dbRole
      // present); JWT/admin/gateway-header identities are governed by roles + RLS, not data-plane scopes.
      if (!opts?.noAuth && identity.dbRole) {
        const requiredScope = requiredDataScope(method, url.pathname);
        if (requiredScope && !(Array.isArray(identity.scopes) && identity.scopes.includes(requiredScope))) {
          return sendJson(res, 403, { code: 'INSUFFICIENT_SCOPE', message: 'Credential scope does not permit this operation', requiredScope });
        }
      }
      const invalidKey = invalidIdempotencyKeyResponse(method, req.headers['idempotency-key']);
      if (invalidKey) return sendJson(res, invalidKey.statusCode, invalidKey.body, invalidKey.headers);
      // SSE routes own the response (streaming); pass req/res and skip the JSON path.
      if (opts?.sse) {
        await handler(groups, { url, identity, registry, req, res, logger });
        return;
      }
      // Webhook trigger ingestion needs the RAW body (HMAC is computed over the exact bytes the
      // sender signed) plus the signature + delivery-id headers; the parsed JSON is a best-effort
      // flow input. The signature is the credential, so this path bypasses the OIDC identity gate
      // (the gateway still injects the workspace's tenant context for the secret lookup).
      if (opts?.webhook) {
        const rawBody = await readRawBody(req);
        let payload;
        try { payload = rawBody ? JSON.parse(rawBody) : {}; } catch { payload = { raw: rawBody }; }
        const ctx = {
          url, identity, registry,
          rawBody,
          payload,
          signatureHeader: req.headers['x-platform-webhook-signature'],
          deliveryId: req.headers['x-platform-webhook-id'],
        };
        const { status, body: out } = await handler(groups, ctx);
        return sendJson(res, status, out);
      }
      const keyedMutation = !opts?.ownsIdempotency && isMutationMethod(method) && req.headers['idempotency-key'] !== undefined;
      let rawBody;
      if (keyedMutation) {
        rawBody = await readBodyBytes(req);
        idempotency = await reserveHttpRequest({ pool: idempotencyPool, key: req.headers['idempotency-key'], method, url: url.href, rawBody, identity, route: opts });
        if (idempotency?.response) {
          const replay = idempotency.response;
          return sendJson(res, replay.statusCode, replay.body, replay.headers);
        }
      }
      let body = {};
      if (method !== 'GET' && method !== 'DELETE') {
        if (rawBody === undefined) body = await readJsonBody(req);
        else {
          try { body = parseJsonBody(rawBody); }
          catch (err) {
            const invalid = { code: 'INVALID_JSON', message: err.message };
            await idempotency?.complete?.({ statusCode: 400, body: invalid });
            return sendJson(res, 400, invalid);
          }
        }
      }

      // `authorization` is threaded through for handlers that must call the control-plane on the
      // caller's behalf (the platform MCP JSON-RPC route forwards the bearer token to the upstream,
      // the only credential the control-plane accepts).
      const { status, body: out, headers } = await httpIdempotencyContext.run(idempotency, () => handler(groups, {
        method, url, identity, body, registry, headers: req.headers, recordAudit, logger,
        authorization: delegatedAuthorizationFromHeaders(req.headers),
      }));
      await idempotency?.complete?.({ statusCode: status, body: out, headers });
      return sendJson(res, status, out, headers);
    } catch (err) {
      const statusCode = err.statusCode ?? 500;
      if (statusCode >= 500) logger.error?.('[control-plane] request failed:', req.url?.startsWith('/v1/flow-hooks/') ? { code: err.code ?? 'HOOK_START_FAILED' } : requestErrorForLog(err, req.url));
      const envelope = {
        code: publicErrorCode(err, 'CONTROL_PLANE_ERROR'),
        message: statusCode === 503 && err.code === 'WORKFLOW_BACKEND_UNAVAILABLE'
          ? 'Recorded workflow backend is temporarily unavailable.'
          : err.code === 'APPROVER_IDENTITY_UNAVAILABLE_RETRY' ? 'Cannot check approval roles; please retry'
          : statusCode >= 500 ? 'Internal server error' : err.message,
      };
      if (statusCode === 501 && envelope.code === 'CAPABILITY_UNAVAILABLE' && err.capability === 'vector_search') {
        envelope.capability = 'vector_search';
        envelope.message = VECTOR_UNAVAILABLE_MESSAGE;
      }
      if (err.code === 'FLOW_IN_USE' && Array.isArray(err.users)) envelope.detail = { users: err.users };
      if (err.code === 'BODY_TOO_LARGE') envelope.limitBytes = err.limitBytes;
      // Flow validation failures carry a node-scoped error array (FLW-E codes + nodeId) — surface
      // it on the 422 envelope so the console can highlight the offending canvas nodes.
      if (Array.isArray(err.errors) && statusCode < 500) envelope.errors = err.errors;
      // Quota breaches (429 QUOTA_EXCEEDED) carry the breached dimension so the caller can show
      // which limit was hit (spec: body indicates the breached dimension).
      if (err.dimension && statusCode < 500) envelope.dimension = err.dimension;
      // A second, different approval decision says who decided first and when.
      if (err.code === 'ALREADY_DECIDED') Object.assign(envelope, { decidedBy: err.decidedBy, decidedAt: err.decidedAt });
      if (err.code === 'APPROVAL_VALUES_INVALID') Object.assign(envelope, { field: err.field, reason: err.reason });
      if (err.code === 'RUN_OUTCOME_UNKNOWN') envelope.stepIds = err.stepIds;
      // A retry can recover a lost engine receipt with this same operation key. Do not
      // freeze a temporary preflight refusal into its final response for 24 hours.
      const retryPreflightRefusal = method === 'POST'
        && metric.route.endsWith('/executions/{executionId}/retries')
        && !idempotency?.retryEngineContacted && [401, 403, 429].includes(statusCode);
      if (statusCode >= 500 || retryPreflightRefusal) await idempotency?.release?.().catch(() => {});
      else await idempotency?.complete?.({ statusCode, body: envelope }).catch(() => {});
      return sendJson(res, statusCode, envelope, err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : undefined);
    }
  });
}
