import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateOciAuthorization } from '../../apps/control-plane/oci-authorization.mjs';

const fixture = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/oci-authorization/fixtures/disabled-tenant.json', import.meta.url)));
test('ctr-oci-authorization v1 rollout fixture and all modes validate', () => {
  assert.equal(validateOciAuthorization(fixture), true);
  for (const mode of ['all', 'selected']) {
    assert.equal(validateOciAuthorization({ ...fixture, mode, acknowledgedRiskVersion: 'risk-v1',
      workspaces: [{ workspaceId: 'workspace-a', byoEnabled: false, registeredSigningKeys: [] }] }), true);
  }
});
test('ctr-oci-authorization rejects unknown fields, modes and invalid grace windows', () => {
  for (const patch of [{ mode: 'enabled' }, { revocationGraceSeconds: -1 }, { revocationGraceSeconds: 86401 },
    { mode: 'all', workspaces: [{ workspaceId: 'workspace-a', byoEnabled: true, registeredSigningKeys: [] }] },
    { revocationGraceSeconds: 0.5 }, { tenantId: 'spoofed' }, { mode: 'selected' }]) {
    assert.equal(validateOciAuthorization({ ...fixture, ...patch }), false);
  }
});
