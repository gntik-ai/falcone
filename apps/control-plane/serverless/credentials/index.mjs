import { sign, verify as verifySignature } from 'node:crypto';
import { verifyClaims, verifyClaimsNoHostOperation } from './claims.mjs';

const reject = (reason) => ({ verdict: 'reject', reason });
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Malformed credential');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error('Malformed credential');
  return bytes;
};
const scopeFields = ['tenant', 'workspace', 'pool_profile', 'revision', 'activation', 'attempt'];

// All callbacks are trusted host dependencies, never request-provided functions.
// authenticateCaller verifies ctr-platform-service-identity v2; authorize returns
// verified admission scope and grants; reserveContext resolves an existing quota reservation.
export function createIssuer({ authenticateCaller, authorize, reserveContext, keySource,
  maxLifetimeSeconds, clock = () => Date.now() / 1000 } = {}) {
  return async function issue(request) {
    try {
      if (!Number.isFinite(maxLifetimeSeconds) || maxLifetimeSeconds <= 0) return reject('invalid-lifetime-config');
      if (!request?.serviceIdentity) return reject('unauthenticated-caller');
      const caller = await authenticateCaller(request?.serviceIdentity);
      if (!caller) return reject('unauthenticated-caller');
      if (!request.authorization) return reject('missing-authorization');
      const authorization = await authorize(caller, request?.authorization);
      if (!authorization) return reject('missing-authorization');
      if (!request.quotaReservation) return reject('missing-quota-reservation');
      const reservation = await reserveContext(caller, request?.quotaReservation);
      if (!reservation || !scopeFields.every((field) => reservation[field] === authorization[field])) {
        return reject('missing-quota-reservation');
      }
      const now = clock();
      const lifetime = request?.lifetimeSeconds;
      if (!Number.isFinite(now) || now < 0 || !Number.isFinite(lifetime) || lifetime <= 0
        || !Number.isFinite(authorization.attempt_deadline)) return reject('invalid-lifetime');
      const claims = {
        iss: 'falcone:admission-dispatch', aud: authorization.audience,
        ...Object.fromEntries(scopeFields.map((field) => [field, authorization[field]])),
        iat: now,
        exp: Math.min(now + lifetime, now + maxLifetimeSeconds, authorization.attempt_deadline),
        allowed_capabilities: structuredClone(authorization.pinned_grants),
      };
      // Reuse the complete contract checks before signing. No handles are minted here.
      const context = {
        ...Object.fromEntries(scopeFields.map((field) => [field, claims[field]])),
        now, audience: claims.aud, max_lifetime_seconds: maxLifetimeSeconds,
        attempt_deadline: authorization.attempt_deadline, attempt_state: 'active',
        pinned_grants: claims.allowed_capabilities, requested_capability: claims.allowed_capabilities?.[0],
        holder: 'wasm-host-binding', presented_handle: 'issuance_validation',
        handle_registry: [{ handle: 'issuance_validation', attempt: claims.attempt, state: 'active' }],
      };
      const validation = (Array.isArray(claims.allowed_capabilities) && claims.allowed_capabilities.length === 0
        ? verifyClaimsNoHostOperation : verifyClaims)(claims, context);
      if (validation.verdict !== 'accept') return reject(validation.reason);
      const { kid, key } = await keySource.getSigningKey();
      if (typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(kid)
        || key?.type !== 'private' || key.asymmetricKeyType !== 'ed25519') return reject('signing-unavailable');
      const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid })}.${encode(claims)}`;
      const credential = `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}`;
      return { verdict: 'accept', reason: null, credential };
    } catch {
      // Never propagate dependency exceptions, which may contain signing material.
      return reject('issuance-failed');
    }
  };
}

// keySet is a host-owned Map of active kid -> public KeyObject. Removing a key
// retires it immediately. No fetching, grace period, or token-selected key URLs.
function verifyCredential(credential, context, keySet, checkClaims) {
  try {
    if (typeof credential !== 'string' || credential.length > 65536) return reject('malformed-credential');
    const parts = credential.split('.');
    if (parts.length !== 3) return reject('malformed-credential');
    const header = JSON.parse(decode(parts[0]).toString('utf8'));
    if (!header || Object.keys(header).sort().join(',') !== 'alg,kid,typ'
      || header.alg !== 'EdDSA' || header.typ !== 'JWT'
      || typeof header.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid)) return reject('malformed-credential');
    const key = keySet.get(header.kid);
    if (!key) return reject('unknown-or-retired-key');
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return reject('invalid-verification-key');
    if (!verifySignature(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, decode(parts[2]))) {
      return reject('invalid-signature');
    }
    const claims = JSON.parse(decode(parts[1]).toString('utf8'));
    const result = checkClaims(claims, context);
    // Return only authenticated scope, never caller assertions or token internals.
    return result.verdict === 'accept' ? { ...result, claims } : result;
  } catch {
    return reject('malformed-credential');
  }
}

export function verify(credential, context, keySet) {
  return verifyCredential(credential, context, keySet, verifyClaims);
}

// Authenticates an empty-grant execution context; never authorizes a host call.
export function verifyNoHostOperation(credential, context, keySet) {
  return verifyCredential(credential, context, keySet, verifyClaimsNoHostOperation);
}
