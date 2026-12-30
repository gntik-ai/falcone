import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFunctionHosts, httpGrants, hostChanges } from '../function-egress.mjs';
import { builtFunctionPolicy } from '../function-builds/upload.mjs';
import { secretGrants } from '../function-secret-refs.mjs';
import { auditEventForRoute } from '../audit-writer.mjs';

const env = { FUNCTION_EGRESS_ENABLED: 'true', PUBLIC_DOMAIN_ROOT: 'falcone.example.org' };

test('host validation refuses each invalid entry and identifies it', () => {
  for (const host of ['API.example.com', 'https://api.example.com', 'api.example.com:443', 'api.example.com/path', '127.0.0.1', '[::1]', '*.example.com', 'localhost', 'api.local', 'api.internal', 'api.svc', 'falcone.example.org', 'api.falcone.example.org', 'api.example.com.', 'a..com', '-a.example.com', 'a_.example.com', 'é.example.com', '', null, {}, '0x7f.0.0.1']) {
    assert.throws(() => normalizeFunctionHosts([host], env), error => error.code === 'HTTP_HOST_NOT_ALLOWED' && error.message.includes(JSON.stringify(host)));
  }
  assert.throws(() => normalizeFunctionHosts('api.example.com', env));
  assert.throws(() => normalizeFunctionHosts(null, env));
  assert.throws(() => normalizeFunctionHosts(['api.example.com', 'api.example.com'], env));
  const ten = Array.from({ length: 10 }, (_, index) => `api${index}.example.com`);
  assert.deepEqual(normalizeFunctionHosts(ten, env), ten);
  assert.throws(() => normalizeFunctionHosts([...ten, 'extra.example.com'], env), {
    code: 'HTTP_HOST_NOT_ALLOWED',
    message: 'A Function may name at most 10 hosts: "extra.example.com".'
  });
  assert.deepEqual(normalizeFunctionHosts(['xn--bcher-kva.example.com'], env), ['xn--bcher-kva.example.com']);
});

test('outside calls default to disabled and the installation allowlist only narrows names', () => {
  for (const setting of [undefined, 'false', 'TRUE']) assert.throws(() => normalizeFunctionHosts(['api.example.com'], { FUNCTION_EGRESS_ENABLED: setting }), { code: 'HTTP_EGRESS_DISABLED' });
  assert.deepEqual(normalizeFunctionHosts([], {}), []);
  assert.throws(() => normalizeFunctionHosts(['api.example.com'], { FUNCTION_EGRESS_ENABLED: 'true' }), { code: 'HTTP_EGRESS_MISCONFIGURED' });
  assert.deepEqual(normalizeFunctionHosts(['api.example.com'], { ...env, FUNCTION_EGRESS_ALLOWED_HOSTS: 'api.example.com, other.example.com' }), ['api.example.com']);
  assert.throws(() => normalizeFunctionHosts(['api.example.com'], { ...env, FUNCTION_EGRESS_ALLOWED_HOSTS: '*.example.com' }));
});

test('each saved host creates one http grant and never changes the secret grants', () => {
  for (const secrets of [[], ['password']]) for (const hosts of [[], ['api.example.com', 'other.example.com']]) {
    const policy = builtFunctionPolicy({ language: 'python', secret_names: secrets, allowed_hosts: hosts }, []);
    assert.deepEqual(policy.grants.filter(grant => grant.family === 'http' && !grant.secretRef), httpGrants(hosts));
    assert.deepEqual(policy.grants.filter(grant => grant.secretRef), secretGrants(secrets));
  }
});

test('deployment audit records added and removed hosts from trusted handler metadata', () => {
  const changes = hostChanges(['old.example.com', 'same.example.com'], ['same.example.com', 'new.example.com']);
  const event = auditEventForRoute({ method: 'POST', path: '/v1/functions/actions', audit: 'workspace.function.deploy' },
    { identity: { tenantId: 't', sub: 'u' }, params: {}, body: { functionEgressAudit: { addedHosts: ['forged.example.com'] } } },
    { statusCode: 202, auditScope: { tenantId: 't', workspaceId: 'w' }, functionEgressAudit: changes });
  assert.deepEqual(event.newState.internetAccess, { addedHosts: ['new.example.com'], removedHosts: ['old.example.com'] });
});

test('private installation domains are valid configuration while their hosts remain forbidden', () => {
  for (const domain of ['falcone.local', 'falcone.internal']) {
    const settings = { ...env, PUBLIC_DOMAIN_ROOT: domain };
    assert.deepEqual(normalizeFunctionHosts(['api.example.com'], settings), ['api.example.com']);
    assert.throws(() => normalizeFunctionHosts([domain], settings));
    assert.throws(() => normalizeFunctionHosts([`api.${domain}`], settings));
  }
  for (const domain of ['', 'bad domain', 'https://falcone.example.org', '127.0.0.1']) {
    assert.throws(() => normalizeFunctionHosts(['api.example.com'], { ...env, PUBLIC_DOMAIN_ROOT: domain }), { code: 'HTTP_EGRESS_MISCONFIGURED' });
  }
});
