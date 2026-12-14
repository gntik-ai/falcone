import { createPublicKey } from 'node:crypto';

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const reject = () => { throw new Error('Signing key unavailable'); };
const base64url = (value) => nonempty(value) && /^[A-Za-z0-9_-]+$/.test(value)
  && Buffer.from(value, 'base64url').toString('base64url') === value;

function parseKeys(document) {
  const jwks = typeof document === 'string' ? JSON.parse(document) : document;
  if (!jwks || !Array.isArray(jwks.keys)) reject();
  const keys = new Map();
  const kids = new Set();
  for (const jwk of jwks.keys) {
    if (!jwk || !nonempty(jwk.kid) || kids.has(jwk.kid)
      || !['RSA', 'EC', 'OKP'].includes(jwk.kty)
      || (jwk.kty === 'RSA' && (!base64url(jwk.n) || !base64url(jwk.e)))
      || ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some((field) => field in jwk)
      || (jwk.use !== undefined && !['sig', 'enc'].includes(jwk.use))
      || (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops)
        || !jwk.key_ops.every(nonempty)))) reject();
    kids.add(jwk.kid);
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if (jwk.use === 'enc' || (jwk.key_ops !== undefined && !jwk.key_ops.includes('verify'))) continue;
    keys.set(jwk.kid, key);
  }
  return keys;
}

// Times are milliseconds. fetchJwks receives a trusted issuer and an AbortSignal,
// and returns a parsed JWKS or JSON string; transport/HTTP errors must reject.
// Refreshes are demand driven. No token-supplied URL is fetched by this module.
// get(issuer, kid) returns a public KeyObject or rejects. Unknown-key refreshes
// allow one attempt per issuer per unknownKidRefreshIntervalMs, including failures.
// Callers must bind issuer to trusted configuration and enforce token algorithms.
export function createJwksCache(configuration = {}) {
  const { maxAgeMs, refreshIntervalMs, unknownKidRefreshIntervalMs, fetchTimeoutMs,
    fetchJwks, clock = Date.now } = configuration ?? {};
  for (const value of [maxAgeMs, refreshIntervalMs, unknownKidRefreshIntervalMs, fetchTimeoutMs]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new TypeError('JWKS budgets must be explicit positive finite numbers');
    }
  }
  if (fetchTimeoutMs > 2 ** 31 - 1 || typeof fetchJwks !== 'function' || typeof clock !== 'function') {
    throw new TypeError('Invalid JWKS fetcher, clock or timeout');
  }
  const issuers = new Map();
  let lastNow = -Infinity;
  function now() {
    const value = clock();
    if (!Number.isFinite(value) || value < lastNow) reject();
    lastNow = value;
    return value;
  }
  async function refresh(issuer, state) {
    const controller = new AbortController();
    let timer;
    try {
      const document = await Promise.race([
        Promise.resolve().then(() => fetchJwks(issuer, { signal: controller.signal })),
        new Promise((_, fail) => {
          timer = setTimeout(() => { controller.abort(); fail(new Error('JWKS fetch timed out')); }, fetchTimeoutMs);
        }),
      ]);
      const keys = parseKeys(document);
      const fetchedAt = now();
      state.keys = keys;
      state.fetchedAt = fetchedAt;
    } catch {
      // Retain the last good set and its original age, including on timeout.
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({
    async get(issuer, kid) {
      if (!nonempty(issuer) || !nonempty(kid)) reject();
      const time = now();
      if (!issuers.has(issuer)) issuers.set(issuer, {
        keys: new Map(), fetchedAt: -Infinity, lastAttempt: -Infinity,
        unknownAttempt: -Infinity, pending: undefined,
      });
      const state = issuers.get(issuer);
      const unknown = !state.keys.has(kid);
      const due = time - state.fetchedAt >= Math.min(refreshIntervalMs, maxAgeMs);
      if (!state.pending && (unknown || due)
        && (unknown ? time - state.unknownAttempt >= unknownKidRefreshIntervalMs
          : time - state.lastAttempt >= Math.min(refreshIntervalMs, maxAgeMs))) {
        state.lastAttempt = time;
        // Every fetch can discover unknown keys, so it consumes this allowance.
        state.unknownAttempt = time;
        state.pending = refresh(issuer, state).finally(() => { state.pending = undefined; });
      }
      if (state.pending) await state.pending;
      if (now() - state.fetchedAt >= maxAgeMs || !state.keys.has(kid)) reject();
      return state.keys.get(kid);
    },
  });
}
