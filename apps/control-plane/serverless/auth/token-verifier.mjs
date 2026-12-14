import { constants, verify } from 'node:crypto';

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const reject = () => { throw new Error('Unauthorized'); };

function decode(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) reject();
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) reject();
  return bytes;
}

// keySet is a trusted Map of kid to RSA public KeyObject. No token URL is used.
// audience must be bound by the deployment to ctr-platform-service-identity.
export function createTokenVerifier(configuration = {}) {
  const { issuer, audience, realms, tenantClaim, workspaceClaim, keySet,
    clock = () => Date.now() / 1000 } = configuration ?? {};
  const allowedRealms = Array.isArray(realms) ? [...realms] : [];
  return async (token) => {
    if (![issuer, audience, tenantClaim, workspaceClaim].every(nonempty)
      || !allowedRealms.length || !allowedRealms.every(nonempty)
      || !keySet || typeof keySet.get !== 'function' || typeof clock !== 'function') reject();
    const parts = typeof token === 'string' ? token.split('.') : [];
    if (parts.length !== 3) reject();
    const header = JSON.parse(decode(parts[0]).toString('utf8'));
    if (!header || header.alg !== 'RS256' || !nonempty(header.kid)
      || header.crit !== undefined || header.b64 !== undefined) reject();
    const key = await keySet.get(header.kid);
    if (!key || key.type !== 'public' || key.asymmetricKeyType !== 'rsa') reject();
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
      { key, padding: constants.RSA_PKCS1_PADDING }, decode(parts[2]))) reject();
    const claims = JSON.parse(decode(parts[1]).toString('utf8'));
    const now = clock();
    if (!claims || claims.iss !== issuer || !Number.isFinite(now)
      || !Number.isSafeInteger(claims.exp) || claims.exp <= now
      || !Number.isSafeInteger(claims.nbf) || claims.nbf > now) reject();
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.every(nonempty) || !audiences.includes(audience)) reject();
    // Keycloak binds the realm to the verified issuer, not an identity header.
    const realm = new URL(issuer).pathname.match(/^\/realms\/([^/]+)$/)?.[1];
    if (!realm || !allowedRealms.includes(realm)
      || (claims.realm !== undefined && claims.realm !== realm)) reject();
    if (![claims[tenantClaim], claims[workspaceClaim], claims.sub].every(nonempty)) reject();
    return Object.freeze({ tenantId: claims[tenantClaim], workspaceId: claims[workspaceClaim], subject: claims.sub });
  };
}
