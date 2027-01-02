// Falcone control-plane HTTP server (kind deploy).
//
// The repo ships many control-plane capabilities as action-style modules
// (main(params, overrides) -> {statusCode, body}) behind APISIX. This server is
// the runnable kind runtime for those modules: it
//   1) validates the incoming Bearer JWT against the Keycloak realm JWKS,
//   2) derives a TRUSTED identity (callerContext + x-* headers) from the verified
//      claims (so the request body can never spoof identity),
//   3) dispatches (method, path) to the real product action module via a
//      data-driven route table, injecting the dependencies each action needs
//      (pg Pool today; more added per family),
//   4) maps the action's {statusCode, body} back to HTTP, with CORS for the SPA.
//
// It is the production-shaped sibling of tests/env/action-runner (which trusts
// gateway-injected headers); here we self-validate the JWT so it works
// regardless of APISIX plugin configuration.
import { PYTHON_DEPLOY_BODY_LIMIT } from './functions-api/revisions/python-component.mjs';
import { createBuildRunner, setActiveBuildRunner } from './function-builds/runner.mjs';
import { createPreparer, setActivePreparer } from './function-builds/preparer.mjs';
import { preparationEnabled, sourceBuildEnabled, sourceBuildTesters } from './function-builds/mode.mjs';
import { readNativeWorkerPools } from './synchronous-native-invoke.mjs';
import { createKubernetesApi } from './kubernetes-api.mjs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { reserveHttpRequest } from '../../packages/internal-contracts/src/http-idempotency.mjs';
import { normalizeWorkspaceBinding } from '../../packages/internal-contracts/src/workspace-binding.mjs';
import { requestErrorForLog } from '../../packages/internal-contracts/src/request-log.mjs';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createMultiRealmVerifier, deriveRealmTopology, jwtVerifierOptionsFromEnv } from './jwt-verify.mjs';
import { loadRoutes as compileRoutes, matchRoute as matchCompiledRoute } from './route-table.mjs';
import { invokeRoute } from './route-invoke.mjs';
import { routes as seedRoutes } from './routes.mjs';
import { LOCAL_HANDLERS } from './b-handlers.mjs';
import * as tenantStore from './tenant-store.mjs';
import { createRuntimeTeardownCoordinator, createProductionRuntimeAdapter } from './runtime-teardown-coordinator.mjs';
import { createSaRevocationCheck, clientIdFromClaims, isServiceAccountClientId } from './sa-revocation.mjs';
import { runWithRetry, migrationRetryConfig } from './schema-retry.mjs';
import { resolveWebhookKeyBeforeServing, sanitizedWebhookBootstrapError } from './webhook-key-runtime.mjs';
import { setWebhookKeyContext } from './webhook-handlers.mjs';
import { tenantIdentitiesEnabled } from './storage-handlers.mjs';
import { cleanupLegacyWorkspaceIdentities } from './seaweedfs-identity.mjs';
import { configureFunctionBuildMetrics, recordHttp, recordKnativeDependencyEvent, renderMetrics, setHttpRouteTemplates, METRICS_CONTENT_TYPE } from './metrics-registry.mjs';
import { recordRouteAudit, recordRouteDenial, validateRouteAuditCoverage } from './audit-writer.mjs';
import { recordAuditEvent } from './audit-store.mjs';
import { withPostgresSsl } from './transport-security.mjs';
import { isJsonBody, normalizeJsonBody } from './request-body.mjs';
import { listenAfterRequiredGates } from './control-plane-startup.mjs';
import { resolveWebhookDatabasePrincipalNames } from './webhook-database-principals.mjs';
import { prepareControlPlaneDatabases } from './control-plane-database-startup.mjs';
import { createKnativeRuntimeSource } from './knative-runtime.mjs';
import {
  isKnativeStatusObserver,
  knativeRuntimeAuthenticationError,
  knativeRuntimeAuthorizationError,
} from './knative-runtime-handlers.mjs';
import { createRuntimeCleanupRepository, recoverFunctionCleanupObligations } from './runtime-cleanup-repository.mjs';
import { deleteKnativeService } from './function-executor.mjs';
import { secretBackendHealth } from './fn-handlers.mjs';
import { createBackgroundRunner, setActiveBackgroundRunner } from './function-background.mjs';
import { flowFunctionInvocationSettings } from './flow-function-invoke.mjs';
import { startSecretGrantServer } from './function-secret-grant.mjs';
import { getSharedVaultStore } from './vault-secrets.mjs';
import { respondHealth } from './health-response.mjs';
import { readRecordRetentionSettings } from '../../packages/internal-contracts/src/record-retention.mjs';
import { createRecordRetentionWorker } from './record-retention-worker.mjs';

const { Pool } = pg;

const PORT = Number(process.env.PORT ?? 8080);
// DB_URL wins if set; otherwise the pg driver reads standard PG* env vars
// (PGHOST/PGUSER/PGPASSWORD/PGDATABASE/PGPORT) — the secure path, with PGPASSWORD
// injected from the postgres Secret via secretKeyRef (no plaintext password).
const DB_URL = process.env.DB_URL || null;
const WEBHOOK_SCHEMA_DATABASE_URL = process.env.WEBHOOK_SCHEMA_DATABASE_URL || null;
const WEBHOOK_RUNTIME_DATABASE_URL = process.env.WEBHOOK_RUNTIME_DATABASE_URL || null;
const WEBHOOK_KEY_WRITE_DATABASE_URL = process.env.WEBHOOK_KEY_WRITE_DATABASE_URL || null;
const WEBHOOK_KEY_LIFECYCLE_DATABASE_URL =
  process.env.WEBHOOK_KEY_LIFECYCLE_DATABASE_URL || null;
const JWKS_URL = process.env.KEYCLOAK_JWKS_URL
  ?? 'http://falcone-keycloak:8080/realms/in-falcone-platform/protocol/openid-connect/certs';
const ISSUER = process.env.KEYCLOAK_ISSUER || null;   // optional exact-match check
const ROUTE_MAP_FILE = process.env.ROUTE_MAP_FILE || null; // optional JSON merged over seedRoutes
const knativeRuntime = createKnativeRuntimeSource({ env: process.env });
// Handle for the durable Function cleanup interval so shutdown can stop it gracefully (parity with
// the executor's MCP cleanup timer). Declared at module scope because it is assigned inside
// bootstrapControlPlane() and cleared in the SIGINT/SIGTERM handler below.
let functionCleanupTimer = null;
let recordRetentionWorker = null;
let buildRunner = null; // source builds (non-production beta): created at startup only when the switch is fully on
let preparer = null; // takes successful builds into service; same switch
let backgroundRunner = null; // runs the calls accepted with responseMode "accepted"
let secretGrantServer = null; // internal only: the Functions pool reads workspace secrets here

const pool = DB_URL
  ? new Pool(withPostgresSsl({ connectionString: DB_URL, max: 12 }))
  : new Pool(withPostgresSsl({ max: 12 }));
configureFunctionBuildMetrics(pool);
// Always provide the aggregate teardown boundary. Without a live runtime adapter it fails closed
// and returns 202, preventing destructive registry purges during an outage.
const runtimeTeardownCoordinator = createRuntimeTeardownCoordinator({ store: tenantStore, runtime: createProductionRuntimeAdapter({ knativeRuntime }) });
const webhookSchemaPool = WEBHOOK_SCHEMA_DATABASE_URL
  ? new Pool(withPostgresSsl({ connectionString: WEBHOOK_SCHEMA_DATABASE_URL, max: 1 }))
  : null;
const webhookRuntimePool = WEBHOOK_RUNTIME_DATABASE_URL
  ? new Pool(withPostgresSsl({ connectionString: WEBHOOK_RUNTIME_DATABASE_URL, max: 12 }))
  : null;
const webhookWritePool = WEBHOOK_KEY_WRITE_DATABASE_URL
  ? new Pool(withPostgresSsl({ connectionString: WEBHOOK_KEY_WRITE_DATABASE_URL, max: 4 }))
  : null;
const webhookLifecyclePool = WEBHOOK_KEY_LIFECYCLE_DATABASE_URL
  ? new Pool(withPostgresSsl({ connectionString: WEBHOOK_KEY_LIFECYCLE_DATABASE_URL, max: 1 }))
  : null;

async function closePools(...candidates) {
  const pools = [...new Set(candidates.filter(Boolean))];
  await Promise.allSettled(pools.map((candidate) => candidate.end()));
}

function listenForRequests() {
  return new Promise((resolve, reject) => {
    const onError = (caught) => reject(caught);
    server.once('error', onError);
    server.listen(PORT, () => {
      server.off('error', onError);
      console.log(`[control-plane] listening on :${PORT}; routes=${ROUTES.length}; jwks=${JWKS_URL}`);
      resolve();
    });
  });
}
// Multi-realm JWT verifier (parity with apps/control-plane-executor/src/runtime/jwt-verify.mjs, #622): trusts
// tokens from the platform realm AND from any per-tenant realm under the same Keycloak base (derived
// from JWKS_URL/ISSUER), fetching each realm's JWKS on demand. For a tenant-realm token the tenant id
// comes from the cryptographically-verified issuer (the realm name), not a forgeable claim.
// Service-account revocation/rotation propagation (fix-sa-credential-revocation-invalidate-tokens,
// #684). After offline JWT validation, reject any service-account access token whose credential has
// been revoked (service_accounts.status='revoked') or rotated (its `iat` predates
// credentials_invalidated_at). The lookup is SCOPED by the realm (== tenant id) derived from the
// verified issuer — the SA client id is not globally unique — using the SAME Keycloak topology the
// verifier derives (deriveRealmTopology). Per-(realm,client-id) lookups are cached for
// SA_REVOCATION_CACHE_MS, also the upper bound on the propagation window (default 10000 → ≤10s; 0 = no
// cache = immediate). Non-SA (user/owner) tokens never reach the DB — pre-filtered on the `sa-` prefix.
const { realmsBase: SA_REALMS_BASE, platformRealm: SA_PLATFORM_REALM } = deriveRealmTopology(ISSUER, JWKS_URL);
// Env parse that treats unset/blank as "use the default" (Number('') === 0 would silently disable the
// cache); only an explicit finite number overrides.
const numEnv = (v, dflt) => (v == null || v === '' || !Number.isFinite(Number(v)) ? dflt : Number(v));
const SA_REVOCATION_CACHE_MS = numEnv(process.env.SA_REVOCATION_CACHE_MS, 10_000);
// Small clock-skew allowance (seconds) for the rotate watermark — distinct from the JWT exp/nbf clock
// tolerance. Keep it ≤1 so the natural mint→rotate→probe flow (gap ≥2s) always rejects a pre-rotation
// token; see docs (a same-second-as-rotation token is an inherent <1s blind spot of second-grained iat).
const SA_REVOCATION_SKEW_SEC = numEnv(process.env.SA_REVOCATION_SKEW_SEC, 1);
const saRevocationCheck = createSaRevocationCheck({
  pool,
  store: tenantStore,
  realmsBase: SA_REALMS_BASE,
  platformRealm: SA_PLATFORM_REALM,
  cacheMs: SA_REVOCATION_CACHE_MS,
  alphaProofScope: process.env.FUNCTIONS_INSTALLATION_SCOPE === 'non-production' ? process.env.ALPHA_PROOF_SCOPE : undefined,
  skewSec: SA_REVOCATION_SKEW_SEC,
});
const jwtVerifier = createMultiRealmVerifier({
  ...jwtVerifierOptionsFromEnv(),
  jwksUrl: JWKS_URL,
  revocationCheck: saRevocationCheck,
});

// ---- route table -----------------------------------------------------------
// Each route: { method, path, module, export, invoke, deps?, auth?,
//   mergeBodyIntoParams?, mergeQueryIntoParams?, defaults?, setClientModule? }.
// `path` is an Express-ish template: `{param}` -> named capture, trailing `/*`
// or `*` -> match-rest. Compiled to a RegExp with named groups once at load.
let ROUTES = [];
const warnedUnauditedRoutes = new Set();
function loadRoutes(extra = [], { warnUnaudited = false } = {}) {
  // Seed gaps fail startup; external-only route gaps remain warnings (#971).
  validateRouteAuditCoverage(seedRoutes);
  ROUTES = compileRoutes(extra, seedRoutes);
  for (const route of ROUTES) {
    const key = `${route.method} ${route.path}`;
    if (warnUnaudited && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method) && route.audit == null
      && !warnedUnauditedRoutes.has(key)) {
      warnedUnauditedRoutes.add(key);
      console.warn(`[control-plane] unaudited ROUTE_MAP_FILE route: ${key}`);
    }
  }
  setHttpRouteTemplates(ROUTES.map(route => route.path));
}
function matchRoute(method, path) { return matchCompiledRoute(ROUTES, method, path); }

// ---- helpers (shared shape with tests/env/action-runner) -------------------
function lowercaseHeaders(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
  return out;
}
const DEFAULT_BODY_LIMIT = 8e6;
function readBody(req, limit = DEFAULT_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = []; let len = 0; let exceeded = false;
    req.on('data', (c) => {
      if (exceeded) return;
      const bytes = Buffer.isBuffer(c) ? c : Buffer.from(c);
      len += bytes.length;
      if (len > limit) {
        exceeded = true;
        chunks.length = 0;
        // Drain without retaining bytes so proxies can finish forwarding the request.
        return;
      }
      chunks.push(bytes);
    });
    req.on('end', () => {
      if (!exceeded) return resolve(Buffer.concat(chunks));
      const code = limit === DEFAULT_BODY_LIMIT ? 'BODY_TOO_LARGE' : 'COMPONENT_TOO_LARGE';
      reject(Object.assign(new Error(`Request body limit is ${limit} bytes`), {
        statusCode: 413, code, limitBytes: limit,
      }));
    });
    req.on('error', reject);
  });
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,content-type,x-correlation-id,idempotency-key',
  'Access-Control-Expose-Headers': 'X-Idempotency-Replayed',
  'Access-Control-Max-Age': '600'
};
function sendJson(res, statusCode, body, extra = {}) {
  const payload = body == null ? '' : JSON.stringify(body);
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload), ...CORS, ...extra });
  res.end(payload);
}

// ---- identity: verify the Bearer JWT, derive trusted claims ----------------
const KNOWN_ROLE_TO_ACTORTYPE = [
  ['superadmin', 'superadmin'], ['platform_admin', 'superadmin'], ['platform_operator', 'internal'],
  ['tenant_owner', 'tenant_owner'], ['tenant_admin', 'tenant_owner'],
  ['workspace_admin', 'workspace_admin'], ['workspace_owner', 'workspace_admin']
];
function deriveActorType(claims) {
  if (claims.actor_type) return claims.actor_type;
  const roles = claims?.realm_access?.roles ?? [];
  for (const [role, type] of KNOWN_ROLE_TO_ACTORTYPE) if (roles.includes(role)) return type;
  return 'tenant_member';
}
async function authenticate(headers) {
  const auth = headers['authorization'];
  if (!auth || !/^bearer\s+/i.test(auth)) return null;
  const token = auth.replace(/^bearer\s+/i, '');
  const { payload, trust } = await jwtVerifier.verify(token);
  const roles = payload?.realm_access?.roles ?? [];
  const scopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean)
    : (Array.isArray(payload.scopes) ? payload.scopes : []);
  // For a per-tenant realm token the tenant id IS the verified issuer's realm name — it is
  // cryptographically bound to the signature and cannot be forged by a claim, so a tenant-A token
  // can never act as tenant B. Platform/legacy tokens keep the tenant_id claim.
  const tenantId = trust.kind === 'tenant' ? trust.realm : (payload.tenant_id ?? null);
  const binding = normalizeWorkspaceBinding(payload.workspace_id, payload.workspace_ids);
  const workspaceIds = binding.plural ?? (binding.singular === undefined ? [] : [binding.singular]);
  return {
    sub: payload.sub,
    username: typeof payload.preferred_username === 'string' ? payload.preferred_username : null,
    email: typeof payload.email === 'string' ? payload.email : null,
    tenantId,
    workspaceId: binding.singular ?? null,
    ...(!binding.valid ? { invalidWorkspaceBinding: true } : {}),
    workspaceIds,
    actorType: deriveActorType(payload),
    privilegeDomains: payload.privilegeDomains ?? payload.privilege_domains ?? {},
    isServiceAccount: isServiceAccountClientId(clientIdFromClaims(payload)),
    clientId: clientIdFromClaims(payload),
    trustKind: trust.kind,
    roles, scopes,
    // The trusted x-* headers a Falcone action / buildCallerContext expects.
    trustedHeaders: {
      'x-auth-subject': payload.sub ?? '',
      'x-tenant-id': tenantId ?? '',
      'x-workspace-id': binding.singular ?? '',
      'x-actor-type': deriveActorType(payload),
      'x-actor-roles': roles.join(','),
      'x-actor-scopes': scopes.join(',')
    }
  };
}
function callerContextFrom(identity, correlationId) {
  return {
    actor: { id: identity.sub, trustKind: identity.trustKind, type: identity.actorType, tenantId: identity.tenantId,
      roles: identity.roles, scopes: identity.scopes, workspaceIds: identity.workspaceIds },
    tenantId: identity.tenantId, workspaceId: identity.workspaceId, correlationId: correlationId ?? null
  };
}
function authzOk(route, identity) {
  const need = route.auth;
  if (!need || need === 'public' || need === 'authenticated') return true;
  if (need === 'superadmin') return identity.actorType === 'superadmin' || identity.actorType === 'internal'
    || identity.roles.includes('superadmin') || identity.roles.includes('platform_admin');
  if (need === 'tenant_owner') return ['tenant_owner', 'tenant_admin', 'superadmin', 'internal'].includes(identity.actorType)
    || identity.roles.some((r) => ['tenant_owner', 'tenant_admin', 'superadmin', 'platform_admin'].includes(r));
  // Read-only platform runtime status: authorize EXACTLY the platform-observer roles the web console
  // gates the runtime page on (isKnativeStatusObserver). Role-only, with no actor_type fallback, so a
  // token asserting actor_type=superadmin without a platform role cannot out-grant the UI.
  if (need === 'knative_status') return isKnativeStatusObserver(identity);
  return true; // unknown -> defer to the action's own check
}

// ---- dependency injection + invoke (mirrors the proven shim) ----------------
const setClientDone = new Set();
async function ensureSetClient(route) {
  const mod = route.setClientModule;
  if (!mod || setClientDone.has(mod)) return;
  const imported = await import(mod);
  if (typeof imported.setClient === 'function') imported.setClient(pool);
  setClientDone.add(mod);
}
function routeNeedsDb(route) {
  return (route.deps ?? []).some((d) => d === 'db' || d === 'pg') || (route.invoke === 'params-pg');
}
const handlerCache = new Map();
async function loadHandler(route) {
  const key = route.module + '#' + route.export;
  if (!handlerCache.has(key)) {
    const mod = await import(route.module);
    const fn = mod[route.export];
    if (typeof fn !== 'function') throw Object.assign(new Error(`route ${route.path} export ${route.export} not a function`), { statusCode: 500 });
    handlerCache.set(key, fn);
  }
  return handlerCache.get(key);
}
// `db` is a DEDICATED pooled client (not the Pool) for routes that need it, so
// the actions' multi-statement transactions (BEGIN/INSERT/COMMIT) run on one
// connection. Released by the caller after the handler resolves.
// ---- request handler -------------------------------------------------------
const server = http.createServer({
  // Outlive the proxies' 60-second idle timeout to avoid connection reuse races and POST 502s.
  keepAliveTimeout: 75_000,
  headersTimeout: 80_000,
  // Bound the time spent receiving a body, including discarded oversized uploads.
  requestTimeout: 300_000,
}, async (req, res) => {
  const method = (req.method ?? 'GET').toUpperCase();
  // Prometheus scrape endpoint (no auth) — this process's HTTP metrics (#499).
  if (method === 'GET' && (req.url === '/metrics' || req.url === '/metrics/')) {
    res.writeHead(200, { 'content-type': METRICS_CONTENT_TYPE });
    return res.end(renderMetrics(secretBackendHealth()));
  }
  const startNs = process.hrtime.bigint();
  const metric = { method, route: 'unmatched', tenantId: '' };
  res.on('finish', () => recordHttp({ ...metric, status: res.statusCode, durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9 }));
  // Keep verified attribution available to the mapped-error path (#958).
  let route = null, identity = null, correlationId = null, routeParams = {}, idempotency = null;
  const reply = async (statusCode, body, headers = {}) => {
    await idempotency?.complete?.({ statusCode, body, headers });
    return sendJson(res, statusCode, body, headers);
  };
  try {
    const parsed = new URL(req.url, `http://localhost:${PORT}`);
    const path = parsed.pathname;
    if (method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (path === '/healthz' || path === '/readyz') {
      metric.route = 'health';
      return respondHealth(res, { pool, secretBackendHealth, sendJson });
    }
    if (path === '/') {
      metric.route = 'root';
      return sendJson(res, 200, { service: 'in-falcone-control-plane', routes: ROUTES.length });
    }

    const matched = matchRoute(method, path);
    if (!matched) return sendJson(res, 404, { code: 'NO_ROUTE', message: `No action mapped for ${method} ${path}` });
    if (matched.route.localHandler === 'functionBackendSelection' && process.env.FUNCTIONS_NATIVE_ALPHA !== 'true') return sendJson(res, 404, { code: 'NO_ROUTE' });
    // Off (not configured, or not non-production) is indistinguishable from an unmapped path.
    if (['flowAiCompletion', 'fnFlowInvoke', 'flowStoragePut', 'flowStorageGet', 'flowEventsPublish', 'flowMongoQuery'].includes(matched.route.localHandler) && !flowFunctionInvocationSettings()) return sendJson(res, 404, { code: 'NO_ROUTE', message: `No action mapped for ${method} ${path}` });
    route = matched.route;
    metric.route = route.path;
    routeParams = matched.params;

    const headers = lowercaseHeaders(req.headers);
    correlationId = headers['x-correlation-id'] ?? null;

    // Invitation links allow anonymous account creation and authenticated account linking.
    // A supplied credential is always verified; invalid credentials never fall back to anonymous.
    if (route.auth !== 'public' || (route.optionalIdentity && headers.authorization)) {
      try { identity = await authenticate(headers); }
      catch (e) {
        console.error('[control-plane] token verification failed:', requestErrorForLog(e, req.url));
        return sendJson(res, 401, route.auth === 'knative_status'
          ? knativeRuntimeAuthenticationError('INVALID_TOKEN', correlationId)
          : { code: 'INVALID_TOKEN', message: 'Token verification failed' });
      }
      if (!identity) {
        return sendJson(res, 401, route.auth === 'knative_status'
          ? knativeRuntimeAuthenticationError('UNAUTHENTICATED', correlationId)
          : { code: 'UNAUTHENTICATED', message: 'Missing or invalid Bearer token' });
      }
      if (identity.invalidWorkspaceBinding) {
        void recordRouteDenial(pool, route, { identity, params: matched.params, req },
          { statusCode: 403 }, correlationId, console, 'WORKSPACE_SCOPE_MISMATCH');
        return sendJson(res, 403, route.auth === 'knative_status'
          ? knativeRuntimeAuthorizationError(correlationId)
          : { code: 'FORBIDDEN', message: 'Invalid workspace binding' });
      }
      if (!authzOk(route, identity)) {
        // Route-gate denials must carry the required role too (#958).
        void recordRouteDenial(pool, route, { identity, params: matched.params, req },
          { statusCode: 403 }, correlationId);
        return sendJson(res, 403, route.auth === 'knative_status'
          ? knativeRuntimeAuthorizationError(correlationId)
          : { code: 'FORBIDDEN', message: `requires ${route.auth}` });
      }
    }
    metric.tenantId = identity?.tenantId ?? '';

    const query = Object.fromEntries(parsed.searchParams.entries());
    const rawBody = await readBody(req, route.bodyLimit === 'python-component' ? PYTHON_DEPLOY_BODY_LIMIT : (route.localHandler === 'fnDeploy' && process.env.FUNCTIONS_NATIVE_ALPHA === 'true' ? PYTHON_DEPLOY_BODY_LIMIT : DEFAULT_BODY_LIMIT));
    // A background call keeps its key with the call (per workspace and Function, issue #2435).
    idempotency = isBackgroundInvocation(route, rawBody) ? null
      : await reserveHttpRequest({ pool, key: headers['idempotency-key'], method, url: parsed.href, rawBody, identity, route });
    if (idempotency?.response) {
      const replay = idempotency.response;
      return sendJson(res, replay.statusCode, replay.body, replay.headers);
    }
    const rawContentType = String(req.headers['content-type'] ?? '');
    const contentType = rawContentType.toLowerCase();
    // A non-JSON content-type carries an opaque/binary body (e.g. object uploads): keep the exact
    // bytes for the handler instead of rejecting with INVALID_JSON. JSON (or an unspecified type,
    // for backward compatibility) is parsed as before.
    // Predicate lives in request-body.mjs so storage's `declaresJsonBody` can be defined in terms of
    // it (it answers a different question and diverges on the absent-content-type case only).
    const jsonBody = isJsonBody(contentType);
    let body = {};
    let rawBodyIsBinary = false;
    // An unparsedBody route authenticates the exact bytes first and parses them itself.
    if (rawBody.length && !route.unparsedBody) {
      if (jsonBody) {
        // Parse + validate the JSON body in one place: unparseable bytes -> 400 INVALID_JSON,
        // a body that parses to a non-object (null, array, scalar) -> 400 VALIDATION_ERROR.
        // Rejecting here, before handler dispatch, keeps a malformed body from reaching a
        // handler that derefs body.<field> and throwing an opaque 500 (#666).
        const parsedBody = normalizeJsonBody(rawBody);
        if (!parsedBody.ok) return await reply(parsedBody.statusCode, parsedBody.error);
        body = parsedBody.body;
      } else {
        rawBodyIsBinary = true;
      }
    }

    // Domain B: local control-plane handlers (tenant lifecycle, user management)
    // — real implementations of what the repo only stubs. Dispatched directly,
    // not via the /repo action loader.
    if (route.localHandler) {
      const fn = LOCAL_HANDLERS[route.localHandler];
      if (typeof fn !== 'function') return await reply(500, { code: 'NO_HANDLER', message: `local handler ${route.localHandler} missing` });
      const ctx = {
        params: matched.params,
        query,
        body,
        rawBody,
        contentType,
        rawContentType,
        rawBodyIsBinary,
        identity,
        pool,
        webhookRuntimePool,
        webhookWritePool,
        callerContext: identity ? callerContextFrom(identity, correlationId) : null,
        knativeRuntime,
        runtimeCleanupRepository: createRuntimeCleanupRepository(pool),
        runtimeTeardownCoordinator,
        req,
        res,
        cors: CORS,
      };
      // Streaming routes (e.g. SSE consume) own the response: the handler writes
      // to `res` directly and ends it; we don't sendJson() after.
      if (route.stream) { await fn(ctx, res); return; }
      const result = await fn(ctx);
      // Audit WRITER (#557): record a mutating action into the audit store WITH the
      // request correlation id, scoped to the action's owning tenant. Best-effort and
      // non-blocking — auditing must never fail or slow the action it describes.
      void recordRouteAudit(pool, route, ctx, result, correlationId);
      // Enforcement audit (#594, #958): record a local-handler 403 exactly once.
      void recordRouteDenial(pool, route, ctx, result, correlationId);
      // Forward any response headers a local handler chose to set (e.g. Content-Range /
      // Accept-Ranges for a 206 partial read — #676). Mirrors the OW-proxied path below;
      // skip content-type/content-length (sendJson owns those). Backward-safe: existing
      // handlers don't set `.headers`, so this is a no-op for them.
      const localRespHeaders = {};
      for (const [k, v] of Object.entries(result?.headers ?? {})) {
        if (v == null) continue;
        const lk = k.toLowerCase();
        if (lk === 'content-type' || lk === 'content-length') continue;
        localRespHeaders[k] = String(v);
      }
      return await reply(result?.statusCode ?? 200, result?.body ?? null, localRespHeaders);
    }

    // Inject the TRUSTED identity headers derived from the verified JWT, having
    // first dropped any client-supplied x-* identity header (anti-spoofing).
    const owHeaders = { ...headers };
    for (const k of Object.keys(owHeaders)) {
      if (k === 'x-tenant-id' || k === 'x-workspace-id' || k === 'x-auth-subject' || k.startsWith('x-actor-')) delete owHeaders[k];
    }
    if (identity) Object.assign(owHeaders, identity.trustedHeaders);

    const params = {
      __ow_headers: owHeaders, __ow_path: path, __ow_method: method,
      method, path, query, body,
      ...(route.defaults ?? {}),
      ...(route.mergeQueryIntoParams ? query : {}),
      ...(route.mergeBodyIntoParams && body && typeof body === 'object' ? body : {}),
      ...matched.params
    };
    const callerContext = identity ? callerContextFrom(identity, correlationId) : null;

    const handler = await loadHandler(route);
    // Give transactional actions a dedicated connection (a Pool spreads
    // BEGIN/INSERT/COMMIT across connections -> writes silently roll back).
    let client = null, result;
    try {
      if (routeNeedsDb(route)) client = await pool.connect();
      result = await invokeRoute(route, handler, params, callerContext, identity, client ?? pool, ensureSetClient);
    } finally {
      if (client) client.release();
    }
    // Module mutations use the same best-effort audit metadata as local routes (#971).
    void recordRouteAudit(pool, route, { identity, params: routeParams }, result, correlationId);
    // Module results share the same best-effort denial recorder (#958).
    void recordRouteDenial(pool, route, { identity, params: routeParams, req }, result, correlationId);
    const respHeaders = {};
    for (const [k, v] of Object.entries(result?.headers ?? {})) {
      if (v == null) continue;
      const lk = k.toLowerCase();
      if (lk === 'content-type' || lk === 'content-length') continue;
      respHeaders[k] = String(v);
    }
    await reply(result?.statusCode ?? 200, result?.body ?? null, respHeaders);
  } catch (err) {
    // Query-bearing diagnostics can embed API keys in messages, stacks and causes (#1118).
    // Never echo an exception's message/stack to the client. Return the stable code.
    console.error('[control-plane] request failed:', requestErrorForLog(err, req.url));
    const statusCode = err?.statusCode ?? (err?.code === 'FORBIDDEN' ? 403 : 500);
    void recordRouteDenial(pool, route, { identity, params: routeParams, req },
      { statusCode }, correlationId);
    // Never surface a backend-specific code (e.g. a raw Postgres SQLSTATE like "23505") on a 5xx —
    // those are unmapped internal errors and the SQLSTATE leaks the storage engine (#634). Only echo
    // the stable application code for deliberately mapped client errors (< 500).
    const code = statusCode >= 500 ? 'CONTROL_PLANE_ERROR' : (err?.code ?? 'CONTROL_PLANE_ERROR');
    const envelope = { code, message: statusCode >= 500 ? 'Internal server error'
      : code === 'COMPONENT_TOO_LARGE' ? err.message : code };
    if (err?.limitBytes !== undefined) envelope.limitBytes = err.limitBytes;
    if (statusCode >= 500) await idempotency?.release?.().catch(() => {});
    else await idempotency?.complete?.({ statusCode, body: envelope }).catch(() => {});
    sendJson(res, statusCode, envelope);
  }
});

function isBackgroundInvocation(route, rawBody) {
  if (route.localHandler !== 'fnInvoke' || !rawBody.length) return false;
  const parsed = normalizeJsonBody(rawBody);
  return parsed.ok && parsed.body.responseMode === 'accepted';
}

export async function bootstrapControlPlane() {
  readRecordRetentionSettings(process.env);
  sourceBuildTesters(process.env);
  // A wrong Functions pools file stops the start before anything is touched or bound.
  try { readNativeWorkerPools(process.env); }
  catch (error) {
    console.error(`[control-plane] ${error.message}`);
    process.exit(1);
  }
  try {
    // Parse strict mode/capability configuration before binding the HTTP port. Runtime readiness is
    // read from the chart-owned file and may legitimately be unavailable; malformed env itself is
    // a startup error because silently selecting another ownership mode is unsafe.
    knativeRuntime.status();
    loadRoutes();
    if (ROUTE_MAP_FILE) {
      const extra = JSON.parse(await readFile(ROUTE_MAP_FILE, 'utf8'));
      // Only process startup reports file coverage; embedded route loading stays quiet (#971).
      loadRoutes(Array.isArray(extra) ? extra : [], { warnUnaudited: true });
      console.log(`[control-plane] loaded ${ROUTES.length} routes (seed + route map)`);
    }
    if (!webhookSchemaPool
        || !webhookRuntimePool
        || !webhookWritePool
        || !webhookLifecyclePool) {
      throw Object.assign(
        new Error('Webhook database principal configuration is incomplete'),
        { code: 'WEBHOOK_DATABASE_PRINCIPALS_REQUIRED' },
      );
    }
    const webhookDatabasePrincipals = resolveWebhookDatabasePrincipalNames(process.env);
    await listenAfterRequiredGates({
      applySchema: async () => {
        await runWithRetry(async (attempt) => {
          return prepareControlPlaneDatabases({
            controlPlanePool: pool,
            webhookSchemaPool,
            webhookRuntimePool,
            webhookWritePool,
            webhookLifecyclePool,
            webhookDatabasePrincipals,
            attempt,
          });
        }, migrationRetryConfig());
        await webhookSchemaPool.end();
      },
      resolveWebhookKey: async () => {
        try {
          return await resolveWebhookKeyBeforeServing(
            webhookLifecyclePool,
            process.env,
          );
        } finally {
          await webhookLifecyclePool.end();
        }
      },
      configureWebhookKey: setWebhookKeyContext,
      listen: listenForRequests,
    });
  } catch (caught) {
    console.error(`[control-plane] webhook key bootstrap failed: ${sanitizedWebhookBootstrapError(caught)}`);
    await closePools(
      webhookSchemaPool,
      webhookRuntimePool,
      webhookLifecyclePool,
      webhookWritePool,
      pool,
    );
    process.exit(1);
  }

  // One-shot forward migration for #673 remains best-effort, but it starts only
  // after the mandatory webhook lifecycle gate has succeeded.
  if (tenantIdentitiesEnabled()) {
    cleanupLegacyWorkspaceIdentities()
      .then((r) => {
        if (r.posted) console.log(`[control-plane] #673 legacy identity cleanup Job posted: ${r.jobName}`);
        else if (r.skipped) console.log(`[control-plane] #673 legacy identity cleanup skipped (${r.skipped})`);
        else if (r.error) console.warn('[control-plane] #673 legacy identity cleanup could not post a Job (non-fatal)');
      })
      .catch(() => console.warn('[control-plane] #673 legacy identity cleanup failed (non-fatal)'));
  }

  // Durable Function cleanup recovery. The worker is readiness-gated (it no-ops while Knative is
  // unavailable, so `disabled` mode never touches the database) and claims a bounded batch;
  // concurrent ticks/processes are safe through FOR UPDATE SKIP LOCKED in the repository. The
  // interval handle is retained so the shutdown handler can stop it gracefully.
  const cleanupRepository = createRuntimeCleanupRepository(pool);
  const recoverCleanup = () => recoverFunctionCleanupObligations({
    runtime: knativeRuntime,
    repository: cleanupRepository,
    deleteRuntimeResource: deleteKnativeService,
    onRecovered: async (obligation) => {
      const status = knativeRuntime.status();
      recordKnativeDependencyEvent({
        capability: 'function', operation: 'cleanup', mode: status.mode, state: status.state,
        reason: status.reason, result: 'recovered',
      });
      await recordAuditEvent(pool, {
        actionType: 'workspace.function.cleanup.recovered',
        actorId: 'system:knative-cleanup',
        tenantId: obligation.tenantId,
        workspaceId: obligation.workspaceId,
        outcome: 'succeeded',
        correlationId: obligation.correlationId,
        newState: { operation: 'cleanup', mode: status.mode, state: status.state, reason: status.reason, result: 'recovered' },
      });
    },
    onFailed: async (obligation) => {
      const status = knativeRuntime.status();
      recordKnativeDependencyEvent({
        capability: 'function', operation: 'cleanup', mode: status.mode, state: status.state,
        reason: status.reason, result: 'retry_failed',
      });
      await recordAuditEvent(pool, {
        actionType: 'workspace.function.cleanup.retry-failed',
        actorId: 'system:knative-cleanup',
        tenantId: obligation.tenantId,
        workspaceId: obligation.workspaceId,
        outcome: 'error',
        correlationId: obligation.correlationId,
        newState: { operation: 'cleanup', mode: status.mode, state: status.state, reason: status.reason, result: 'retry_failed' },
      });
    },
  }).catch(() => undefined);
  void recoverCleanup();
  // Its own port, so the gateway's route to the API never reaches it.
  secretGrantServer = await startSecretGrantServer({ env: process.env, pool, vault: getSharedVaultStore() })
    .catch((error) => { console.error(`[control-plane] the Function secret endpoint could not listen: ${error.code ?? 'ERROR'}`); return null; });
  // Prebuilt components wait for the worker too, with or without source builds.
  if (preparationEnabled(process.env)) {
    const kubernetes = createKubernetesApi(process.env);
    kubernetes.catch(() => {});
    // Takes up the preparations a previous process left. Without the cluster API the pool's workers
    // cannot be listed, and only the 120-second rule applies.
    preparer = createPreparer({ pool, env: process.env, request: async (...args) => (await kubernetes).request(...args),
      log: (...args) => console.warn('[control-plane]', ...args) });
    setActivePreparer(preparer);
    preparer.start();
    // The first tick also judges builds left open by a previous process (lost Jobs fail as BUILDER_LOST).
    if (sourceBuildEnabled(process.env)) kubernetes.then((api) => {
      buildRunner = createBuildRunner({ pool, env: process.env, request: api.request,
        log: (...args) => console.warn('[control-plane]', ...args) });
      setActiveBuildRunner(buildRunner);
      buildRunner.start();
    }).catch(() => console.warn('[control-plane] source builds are enabled but the in-cluster client is unavailable'));
  }
  // Takes up the calls a previous process left, and those of new requests.
  backgroundRunner = createBackgroundRunner({ pool, context: { env: process.env, knativeRuntime },
    log: (...args) => console.warn('[control-plane]', ...args) });
  setActiveBackgroundRunner(backgroundRunner);
  backgroundRunner.start();
  functionCleanupTimer = setInterval(recoverCleanup, 30_000);
  functionCleanupTimer.unref();
  recordRetentionWorker = createRecordRetentionWorker({ pool });
  recordRetentionWorker.start();
}

export { server, loadRoutes };

export function closeControlPlaneServer() {
  // Responses finishing during shutdown must not start another 75-second idle wait.
  server.keepAliveTimeout = 1;
  return server.listening
    ? new Promise((resolve) => server.close(resolve))
    : Promise.resolve();
}

// Importing the dispatcher for an embedded caller does not start the process. The runnable
// entry point still completes every required database/runtime gate before binding the port.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await bootstrapControlPlane();
  let shutdownStarted = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      if (functionCleanupTimer) clearInterval(functionCleanupTimer);
      const stopRetention = recordRetentionWorker?.stop();
      buildRunner?.stop();
      preparer?.stop();
      secretGrantServer?.close();
      const closeServer = closeControlPlaneServer();
      // Calls in flight get a moment to be recorded; what is cut off ends as "result unknown".
      Promise.all([closeServer, backgroundRunner?.stop(20_000), stopRetention])
        .then(() => closePools(
          webhookSchemaPool,
          webhookRuntimePool,
          webhookLifecyclePool,
          webhookWritePool,
          pool,
        ))
        .finally(() => process.exit(0));
    });
  }
}
