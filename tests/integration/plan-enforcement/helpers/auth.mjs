/**
 * Keycloak authentication helper.
 *
 * Obtains and caches JWT tokens for superadmin, tenant owner, and
 * workspace admin actors. Tokens are refreshed automatically when
 * they expire (based on `expires_in`).
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { controlPlaneRequest } from './api-client.mjs';
import { env } from '../config/test-env.mjs';

class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

/** @type {Map<string, { token: string, expiresAt: number }>} */
const tokenCache = new Map();

/**
 * Build the Keycloak token endpoint URL.
 * @param {string} realm
 * @returns {string}
 */
function tokenEndpoint(realm) {
  return `${env.KEYCLOAK_URL}/realms/${realm}/protocol/openid-connect/token`;
}

/**
 * Request a token from Keycloak.
 * @param {URLSearchParams} params
 * @param {string} [realm]
 * @returns {Promise<{ access_token: string, expires_in: number }>}
 */
async function requestToken(params, realm = env.KEYCLOAK_REALM) {
  const url = tokenEndpoint(realm);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
  } catch (err) {
    throw new AuthError(`Keycloak unreachable at ${url}: ${err.message}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new AuthError(
      `Keycloak token request failed (${res.status}): ${body}`,
    );
  }

  return res.json();
}

/**
 * Get or refresh a cached token.
 * @param {string} cacheKey
 * @param {() => Promise<{ access_token: string, expires_in: number }>} fetchToken
 * @returns {Promise<string>}
 */
async function getCachedToken(cacheKey, fetchToken) {
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }

  const data = await fetchToken();
  const bufferMs = 10_000; // refresh 10s before actual expiry
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000 - bufferMs,
  });
  return data.access_token;
}

/**
 * Get a superadmin token via client_credentials grant.
 * @returns {Promise<string>}
 */
export function getSuperadminToken() {
  return getCachedToken('superadmin', () => {
    const params = new URLSearchParams();
    params.set('grant_type', 'client_credentials');
    params.set('client_id', env.SUPERADMIN_CLIENT_ID);
    params.set('client_secret', env.SUPERADMIN_CLIENT_SECRET);
    return requestToken(params);
  });
}

/**
 * Provision a disposable tenant owner through the management API and sign in
 * to the tenant realm using the public app client provisioned with the tenant.
 * @param {string} tenantId
 * @returns {Promise<string>}
 */
export function getTenantOwnerToken(tenantId) {
  return getCachedToken(`tenant-owner:${tenantId}`, async () => {
    const token = await getSuperadminToken();
    const tenantPath = `/v1/tenants/${tenantId}`;
    const { status, body } = await controlPlaneRequest('GET', tenantPath, { token });
    if (status !== 200 || !body?.slug || !body?.iamRealm) {
      throw new AuthError(`Could not resolve tenant realm: HTTP ${status}`);
    }

    const username = `plan-owner-${randomUUID()}`;
    const password = randomBytes(24).toString('base64url');
    const user = await controlPlaneRequest('POST', `${tenantPath}/users`, {
      token,
      body: {
        username, password, email: `${username}@example.test`,
        firstName: 'Plan', lastName: 'Owner', roles: ['tenant_owner'],
      },
    });
    if (user.status !== 201) {
      throw new AuthError(`Could not provision tenant owner: HTTP ${user.status}`);
    }

    return requestToken(new URLSearchParams({
      grant_type: 'password', client_id: `${body.slug}-app`, username, password,
    }), body.iamRealm);
  });
}

/**
 * Get a workspace-admin token.
 * @param {string} tenantId
 * @param {string} workspaceId
 * @returns {Promise<string>}
 */
export function getWorkspaceAdminToken(tenantId, workspaceId) {
  return getCachedToken(`ws-admin:${tenantId}:${workspaceId}`, () => {
    const params = new URLSearchParams();
    params.set('grant_type', 'urn:ietf:params:oauth:grant-type:token-exchange');
    params.set('client_id', env.SUPERADMIN_CLIENT_ID);
    params.set('client_secret', env.SUPERADMIN_CLIENT_SECRET);
    params.set('requested_subject', tenantId);
    params.set('audience', workspaceId);
    params.set('subject_token_type', 'urn:ietf:params:oauth:token-type:access_token');
    params.set('requested_token_type', 'urn:ietf:params:oauth:token-type:access_token');
    return requestToken(params);
  });
}

/**
 * Clear all cached tokens (call in global teardown).
 */
export function clearTokenCache() {
  tokenCache.clear();
}
