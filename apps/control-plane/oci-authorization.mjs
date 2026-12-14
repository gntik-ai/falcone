import { readFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

const contract = new URL('../../docs/contracts/serverless/oci-authorization/', import.meta.url);
export const validateOciAuthorization = new Ajv2020({ allErrors: true }).compile(
  JSON.parse(readFileSync(new URL('oci-authorization.v1.schema.json', contract), 'utf8')));
const disabled = () => ({ version: 1, mode: 'none', workspaces: [], acknowledgedRiskVersion: '', revocationGraceSeconds: 0 });
const response = (statusCode, body) => ({ statusCode, body });
const denied = () => response(403, { code: 'FORBIDDEN' });
// Actor-type claims alone never grant OCI administration. Require platform issuer roles.
const superadmin = ctx => ctx.identity?.trustKind === 'platform'
  && ctx.identity.roles?.some(role => role === 'superadmin' || role === 'platform_admin');

export async function ensureOciAuthorizationSchema(pool) {
  await pool.query(readFileSync(new URL('./migrations/001-oci-authorization.sql', import.meta.url), 'utf8'));
}

async function readSetting(pool, tenantId) {
  const { rows } = await pool.query('SELECT setting FROM tenant_oci_authorizations WHERE tenant_id=$1', [tenantId]);
  return rows[0]?.setting ?? disabled();
}

export async function getOciAuthorization(ctx) {
  if (!superadmin(ctx)) return denied();
  return response(200, await readSetting(ctx.pool, ctx.params.tenantId));
}

function validSetting(setting) {
  if (!validateOciAuthorization(setting)) return false;
  const workspaces = new Set();
  for (const workspace of setting.workspaces) {
    if (workspaces.has(workspace.workspaceId)) return false;
    workspaces.add(workspace.workspaceId);
    if (workspace.byoEnabled && !workspace.registeredSigningKeys.length) return false;
    const keys = new Set();
    for (const key of workspace.registeredSigningKeys) {
      if (keys.has(key.keyId) || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(key.publicKeyPem)) return false;
      keys.add(key.keyId);
      try { createPublicKey(key.publicKeyPem); } catch { return false; }
    }
  }
  return true;
}

export async function putOciAuthorization(ctx) {
  if (!superadmin(ctx)) return denied();
  if (!validSetting(ctx.body)) return response(400, { code: 'INVALID_OCI_AUTHORIZATION' });
  const setting = structuredClone(ctx.body);
  const tenantId = ctx.params.tenantId;
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize writes with platform risk-version changes and tenant deletion.
    const { rows: risk } = await client.query('SELECT current_risk_version FROM oci_platform_settings WHERE singleton=TRUE FOR SHARE');
    if (setting.mode !== 'none' && (!risk[0]?.current_risk_version?.trim()
      || setting.acknowledgedRiskVersion !== risk[0].current_risk_version)) {
      await client.query('ROLLBACK');
      return response(409, { code: 'OCI_RISK_ACKNOWLEDGEMENT_REQUIRED' });
    }
    const { rows: tenants } = await client.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE', [tenantId]);
    if (!tenants.length) {
      await client.query('ROLLBACK');
      return response(404, { code: 'TENANT_NOT_FOUND' });
    }
    for (const workspace of setting.workspaces) {
      const { rows } = await client.query('SELECT id FROM workspaces WHERE id=$1 AND tenant_id=$2 FOR SHARE', [workspace.workspaceId, tenantId]);
      if (!rows.length) {
        await client.query('ROLLBACK');
        return response(400, { code: 'INVALID_OCI_WORKSPACE' });
      }
    }
    await client.query(`INSERT INTO tenant_oci_authorizations (tenant_id, setting) VALUES ($1,$2)
      ON CONFLICT (tenant_id) DO UPDATE SET setting=EXCLUDED.setting, updated_at=NOW()`, [tenantId, setting]);
    await client.query('COMMIT');
    return response(200, setting);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function getEffectiveOciAuthorization(ctx) {
  const identity = ctx.identity;
  if (!identity?.tenantId || identity.actorType === 'internal'
    || !identity.roles?.some(role => role === 'tenant_owner' || role === 'tenant_admin')
    || identity.workspaceId || identity.workspaceIds?.length) return denied();
  for (const input of [ctx.params, ctx.query, ctx.body]) {
    if ((input?.tenantId !== undefined && input.tenantId !== identity.tenantId)
      || (input?.tenant_id !== undefined && input.tenant_id !== identity.tenantId)) return denied();
  }
  const setting = await readSetting(ctx.pool, identity.tenantId);
  const { rows } = await ctx.pool.query('SELECT current_risk_version FROM oci_platform_settings WHERE singleton=TRUE');
  const enabled = setting.mode !== 'none' && Boolean(rows[0]?.current_risk_version?.trim())
    && setting.acknowledgedRiskVersion === rows[0].current_risk_version;
  return response(200, {
    version: 1, mode: enabled ? setting.mode : 'none', revocationGraceSeconds: setting.revocationGraceSeconds,
    workspaces: enabled ? setting.workspaces.map(({ workspaceId, byoEnabled }) => ({ workspaceId, byoEnabled })) : [],
  });
}
