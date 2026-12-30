// The one route a Functions worker asks for a secret value (contract host-secret-grant-api v1). It has
// its own listener, which the public gateway never routes to. The request is exactly
// {credential, secret_ref}; the signed execution credential is the whole authentication, and every
// scope comes from it and the database. A value is read from OpenBao for each request, never cached,
// and never written to a log, metric, audit entry or error.
import http from 'node:http';
import { createPublicKey } from 'node:crypto';
import { recordAuditEvent } from './audit-store.mjs';
import { preparationEnabled } from './function-builds/mode.mjs';
import { runningSecretAttempt } from './function-secret-attempts.mjs';
import { SECRET_CREDENTIAL_AUDIENCE, secretValueLongEnough } from './function-secret-refs.mjs';
import { createRevisionRuntimeReader } from './revision-runtime-manifest.mjs';
import { verify } from './serverless/credentials/index.mjs';
import { createMountedKeySource } from './serverless/credentials/key-source.mjs';
import { capabilityGrants } from './serverless/credentials/native-attempt.mjs';
import { validWorkspaceSecretName } from './vault-secrets.mjs';

export const SECRET_GRANT_PATH = '/v1/internal/host-secrets';
export const SECRET_GRANT_DENIAL = '{"verdict":"deny","error":"secret-access-denied"}';
const MAX_BYTES = 64 * 1024;
// The worker waits two seconds; a refusal still has to arrive within them.
const ANSWER_MS = 1800;

// Returns {value, version}, or null for every refusal.
export async function resolveHostSecret(body, { pool, vault, keySource, maxLifetimeSeconds, clock = () => Date.now() / 1000 }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).sort().join(',') !== 'credential,secret_ref') return null;
  const { credential, secret_ref: name } = body;
  if (typeof credential !== 'string' || !validWorkspaceSecretName(name)) return null;
  // Read before verification only to find the attempt; verify() compares every claim with its row.
  const { attempt } = JSON.parse(Buffer.from(credential.split('.')[1] ?? '', 'base64url').toString('utf8'));
  if (typeof attempt !== 'string') return null;
  const row = await runningSecretAttempt(pool, attempt);
  if (!row) return null;
  const scope = { tenant_id: row.tenant_id, workspace_id: row.workspace_id, function_id: row.function_id };
  const grants = capabilityGrants((await createRevisionRuntimeReader(pool)(scope, row.revision_id)).projection.grants);
  const requested = grants.find(grant => grant.secretRef?.name === name);
  if (!requested) return null;
  const { kid, key } = await keySource.getSigningKey();
  const verdict = verify(credential, {
    now: clock(), max_lifetime_seconds: maxLifetimeSeconds, attempt_deadline: new Date(row.deadline).getTime() / 1000,
    tenant: row.tenant_id, workspace: row.workspace_id, pool_profile: row.pool_profile, revision: row.revision_id,
    activation: row.activation_id, attempt: row.attempt_id, audience: SECRET_CREDENTIAL_AUDIENCE, attempt_state: 'active',
    pinned_grants: grants, requested_capability: requested, holder: 'wasm-host-binding',
    presented_handle: 'host_secret_fetch', handle_registry: [{ handle: 'host_secret_fetch', attempt: row.attempt_id, state: 'active' }],
  }, new Map([[kid, createPublicKey(key)]]));
  if (verdict.verdict !== 'accept') return null;
  const stored = await vault.readValue(row.tenant_id, row.workspace_id, name);
  if (!stored || !secretValueLongEnough(stored.value)) return null;
  const version = (await pool.query(`SELECT version_number FROM function_builds
    WHERE tenant_id=$1 AND workspace_id=$2 AND function_id=$3 AND revision_id=$4 ORDER BY created_at DESC, build_id DESC LIMIT 1`,
  [row.tenant_id, row.workspace_id, row.function_id, row.revision_id])).rows[0]?.version_number ?? null;
  // The attempt may have ended while the store was read.
  if (!await runningSecretAttempt(pool, attempt)) return null;
  // A read that cannot be audited is not served.
  await recordAuditEvent(pool, { actionType: 'workspace.function.secret.read', actorId: 'system:function-runtime',
    tenantId: row.tenant_id, workspaceId: row.workspace_id, correlationId: row.activation_id,
    newState: { functionId: row.function_id, versionNumber: version, revisionId: row.revision_id, secretName: name } });
  // The append can wait for the tenant's audit lock, so the state, the deadline and the Function are checked
  // again. Nothing may be awaited between this check and the answer.
  if (!await runningSecretAttempt(pool, attempt)) return null;
  return { value: stored.value, version: String(stored.version) };
}

export function createSecretGrantServer({ answerMs = ANSWER_MS, ...dependencies }) {
  const server = http.createServer((req, res) => {
    let done = false;
    const answer = (status, payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
      res.end(payload);
    };
    const deny = () => answer(403, SECRET_GRANT_DENIAL);
    const timer = setTimeout(deny, answerMs);
    req.on('error', deny);
    if (req.method !== 'POST' || req.url !== SECRET_GRANT_PATH) { req.resume(); return deny(); }
    const chunks = [];
    let length = 0;
    req.on('data', chunk => {
      length += chunk.length;
      if (length > MAX_BYTES) { chunks.length = 0; deny(); } else if (!done) chunks.push(chunk);
    });
    req.on('end', async () => {
      if (done) return;
      try {
        const granted = await resolveHostSecret(JSON.parse(Buffer.concat(chunks).toString('utf8')), dependencies);
        const payload = granted && JSON.stringify(granted);
        if (payload && Buffer.byteLength(payload) <= MAX_BYTES) answer(200, payload);
        else deny();
      } catch {
        // Errors may quote the credential or a value: none is logged or returned.
        deny();
      }
    });
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  return server;
}

// null (nothing listens) unless this installation runs native Functions and names a port.
export async function startSecretGrantServer({ env = process.env, pool, vault }) {
  const configured = env.FUNCTIONS_SECRET_GRANT_PORT?.trim();
  if (!preparationEnabled(env) || !configured) return null;
  const port = Number(configured);
  const maxLifetimeSeconds = Math.min(Number(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS), 300);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !(maxLifetimeSeconds > 0) || !vault
    || !env.NATIVE_EXECUTION_KEY_ID || !env.NATIVE_EXECUTION_KEY_PATH?.startsWith('/')) {
    console.error('[control-plane] the Function secret endpoint is not started: its port, execution key, lifetime or OpenBao settings are incomplete');
    return null;
  }
  const server = createSecretGrantServer({ pool, vault, maxLifetimeSeconds,
    keySource: createMountedKeySource({ kid: env.NATIVE_EXECUTION_KEY_ID, path: env.NATIVE_EXECUTION_KEY_PATH }) });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, resolve);
  });
  return server;
}
