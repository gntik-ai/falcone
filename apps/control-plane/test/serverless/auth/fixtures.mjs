import { generateKeyPairSync, sign } from 'node:crypto';
import { createTokenVerifier } from '../../../serverless/auth/token-verifier.mjs';
import { createRequestGuard } from '../../../serverless/auth/request-guard.mjs';

export const now = Date.parse('2026-01-01T00:00:00Z') / 1000;
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const otherPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const config = {
  issuer: 'https://identity.example.invalid/realms/platform-example',
  audience: 'urn:example:falcone-internal', realms: ['platform-example'],
  tenantClaim: 'tenant', workspaceClaim: 'workspace',
  keySet: new Map([['known', pair.publicKey]]), clock: () => now,
};
export const identity = { tenantId: 'tenant-a', workspaceId: 'workspace-a', subject: 'user-a' };
export const claims = {
  iss: config.issuer, aud: config.audience, realm: 'platform-example',
  exp: now + 300, nbf: now, tenant: 'tenant-a', workspace: 'workspace-a', sub: 'user-a',
};
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
export function token(changes = {}, header = {}, privateKey = pair.privateKey) {
  const input = `${encode({ alg: 'RS256', kid: 'known', ...header })}.${encode({ ...claims, ...changes })}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
export async function invoke(authorization, overrides = {}, headers = {}) {
  const calls = [];
  const guard = createRequestGuard(createTokenVerifier({ ...config, ...overrides }), (_request, context) => {
    calls.push(context);
    return { status: 200 };
  });
  const response = await guard({ headers: { ...headers, ...(authorization === undefined ? {} : { Authorization: authorization }) } });
  return { response, calls };
}
