import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

// Carries the executor's start reservation into its locator transaction.
export const httpIdempotencyContext = new AsyncLocalStorage();

const MUTATIONS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const SAFE_HEADERS = new Set(['content-range', 'accept-ranges', 'etag', 'location', 'retry-after', 'x-correlation-id']);
export const DEFAULT_RESPONSE_CAP = 256 * 1024;

export function isMutationMethod(method) {
  return MUTATIONS.has(method);
}

export function requestFingerprint(method, url, rawBody) {
  const target = new URL(url, 'http://idempotency.local');
  target.searchParams.sort();
  const path = (target.pathname.replace(/\/$/, '') || '/') + target.search;
  return createHash('sha256').update(`${method.toUpperCase()}\n${path}\n`).update(rawBody).digest('hex');
}

// Explicit route metadata can disable body storage. Also fail safe for credentials and opaque
// invocations that can return secret material supplied by a tenant workload.
export function replayUnavailableRoute(path, route = {}) {
  return route.idempotencyReplay === false
    || /\/(?:api-keys|credentials|credential-[^/]+|secrets|service-accounts|clients|federation|invitations)(?:\/|$)/i.test(path)
    || /\/(?:rotate-secret|credential-resets|credential-rotations|token[^/]*|invocations|invoke|rpc|tools\/[^/]+\/calls)(?:\/|$)/i.test(path)
    || /^\/v1\/storage\//.test(path)
    || /\/workspaces\/[^/]+\/database(?:\/|$)/.test(path)
    || /^\/v1\/functions\/actions\/[^/]+\/activations\/[^/]+\/rerun$/.test(path)
    || /^\/v1\/auth\//.test(path);
}

function containsCredential(body) {
  if (!body || typeof body !== 'object') return false;
  return Object.entries(body).some(([name, value]) =>
    /(?:secret|password|credential|private.?key|token|authorization|cookie|api.?key|^key$|^dsn$|^connection$)/i.test(name)
    || containsCredential(value));
}

function response(statusCode, code, headers = {}) {
  return { statusCode, body: { code, message: code }, headers };
}

export function invalidIdempotencyKeyResponse(method, key) {
  if (!isMutationMethod(method) || key === undefined) return null;
  return typeof key !== 'string' || !KEY_PATTERN.test(key)
    ? response(400, 'INVALID_IDEMPOTENCY_KEY') : null;
}

/** Reserve before dispatch. All durable state is Postgres-backed and shared by HTTP replicas. */
export async function reserveHttpRequest({ pool, key, method, url, rawBody, identity, tenantId, principalId, route = {}, maxResponseBytes = process.env.IDEMPOTENCY_MAX_RESPONSE_BYTES } = {}) {
  if (route.proxy) return null;
  const invalidKey = invalidIdempotencyKeyResponse(method, key);
  if (invalidKey) return { response: invalidKey };
  if (!isMutationMethod(method) || key === undefined || route.stream || route.sse || route.noAuth || route.auth === 'public' || route.webhook) return null;
  // Callers pass their already-verified identity. Keep both HTTP planes' subject and
  // API credential namespaces consistent without admitting unverified request fields.
  tenantId ??= identity?.tenantId;
  const subject = identity?.sub ?? identity?.actorId;
  principalId ??= identity?.keyId ? `apikey:${identity.keyId}` : subject ? `subject:${subject}` : undefined;
  if (!pool || !principalId) return { response: response(503, 'IDEMPOTENCY_UNAVAILABLE') };
  const scope = [tenantId ?? '', principalId, key];
  let token = randomUUID();
  const fingerprint = requestFingerprint(method, url, rawBody);
  // reservation_id identifies the operation and survives a release, so it cannot also identify its
  // owner. Every claim writes a new expires_at (microseconds, read as text to keep them): settling
  // matches on it, so a late or repeated release or completion cannot touch a newer claim.
  let claim;
  let record;
  // A release/purge between conflict and SELECT is harmless: retry the atomic insert.
  for (let attempt = 0; attempt < 3; attempt++) {
    const won = await pool.query(`INSERT INTO public.http_idempotency_records
      (tenant_id, principal_id, idempotency_key, reservation_id, fingerprint, state, expires_at)
      VALUES ($1,$2,$3,$4,$5,'in_progress',clock_timestamp() + interval '24 hours')
      ON CONFLICT (tenant_id, principal_id, idempotency_key) DO UPDATE SET
        reservation_id=CASE WHEN http_idempotency_records.expires_at > clock_timestamp()
          AND http_idempotency_records.fingerprint=EXCLUDED.fingerprint
          THEN http_idempotency_records.reservation_id ELSE EXCLUDED.reservation_id END, fingerprint=EXCLUDED.fingerprint,
        state='in_progress', expires_at=EXCLUDED.expires_at, response_status=NULL,
        response_body=NULL, response_headers=NULL, replay_available=false
      WHERE http_idempotency_records.expires_at <= clock_timestamp()
        OR (http_idempotency_records.state='completed' AND http_idempotency_records.response_status IS NULL)
      RETURNING reservation_id, expires_at::text AS claim`, [...scope, token, fingerprint]);
    if (won.rows.length) { ({ reservation_id: token, claim } = won.rows[0]); record = null; break; }
    record = (await pool.query(`SELECT fingerprint, state, response_status, response_body,
      response_headers, replay_available FROM public.http_idempotency_records
      WHERE tenant_id=$1 AND principal_id=$2 AND idempotency_key=$3 AND expires_at > clock_timestamp()
        AND NOT (state='completed' AND response_status IS NULL)`, scope)).rows[0];
    if (record) break;
    if (attempt === 2) return { response: response(409, 'IDEMPOTENCY_KEY_IN_PROGRESS', { 'Retry-After': '1' }) };
  }
  if (record) {
    if (record.fingerprint !== fingerprint) return { response: response(422, 'IDEMPOTENCY_KEY_MISMATCH') };
    if (record.state === 'in_progress') return { response: response(409, 'IDEMPOTENCY_KEY_IN_PROGRESS', { 'Retry-After': '1' }) };
    if (!record.replay_available) return { response: response(409, 'IDEMPOTENCY_REPLAY_UNAVAILABLE') };
    return { response: { statusCode: record.response_status,
      body: record.response_body ? JSON.parse(record.response_body) : null,
      headers: { ...record.response_headers, 'X-Idempotency-Replayed': 'true' } } };
  }
  // Bounded opportunistic cleanup; another caller's active reservation is never deleted early.
  await pool.query(`DELETE FROM public.http_idempotency_records WHERE expires_at <= clock_timestamp() AND ctid IN
    (SELECT ctid FROM public.http_idempotency_records WHERE expires_at <= clock_timestamp() LIMIT 100)`).catch(() => {});
  let settled = false;
  const cap = Number(maxResponseBytes);
  const responseCap = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_RESPONSE_CAP;
  const unavailable = replayUnavailableRoute(new URL(url, 'http://idempotency.local').pathname, route);
  return {
    // For work that forwards its own idempotency key: stable for repeats of this caller's key and request
    // after a release, and fresh once the reservation has expired.
    requestKey: createHash('sha256').update(JSON.stringify([...scope, fingerprint, token])).digest('hex'),
    async release() {
      if (settled) return;
      // A released row (completed without a response) is free to reserve again; it only keeps the
      // operation's identity until it expires.
      await pool.query(`UPDATE public.http_idempotency_records SET state='completed', response_status=NULL
        WHERE tenant_id=$1 AND principal_id=$2 AND idempotency_key=$3 AND reservation_id=$4
          AND expires_at=$5::timestamptz`, [...scope, token, claim]);
      settled = true;
    },
    async complete({ statusCode, body, headers = {} }, transaction = pool) {
      if (settled) return;
      if (statusCode >= 500) return this.release();
      // Once a final result exists, failure to record it must leave the reservation blocking
      // retries. Releasing here could repeat a side effect whose response was lost.
      settled = true;
      const payload = statusCode === 204 || body == null ? '' : JSON.stringify(body);
      const available = !unavailable && !containsCredential(body) && Buffer.byteLength(payload) <= responseCap;
      const safeHeaders = Object.fromEntries(Object.entries(headers)
        .filter(([name]) => SAFE_HEADERS.has(name.toLowerCase()))
        .map(([name, value]) => [name.toLowerCase(), String(value)]));
      await transaction.query(`UPDATE public.http_idempotency_records SET state='completed',
        response_status=$5, response_body=$6, response_headers=$7::jsonb, replay_available=$8
        WHERE tenant_id=$1 AND principal_id=$2 AND idempotency_key=$3 AND reservation_id=$4
          AND expires_at=$9::timestamptz`,
      [...scope, token, statusCode, available ? payload : null, JSON.stringify(safeHeaders), available, claim]);
    },
  };
}
