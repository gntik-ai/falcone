import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createNamespaceResolver } from '../../apps/control-plane/namespace-resolver.mjs';
import { createServerlessAdmissionDispatch } from '../../apps/control-plane/serverless-admission-dispatch.mjs';

const fixture = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/namespace-bindings/fixtures/v1/cases.json', import.meta.url)));
const identity = { tenantId: 'tenant-a' };
const revision = { profile: 'python' };

test('unmapped admission and dispatch stop before all writers', async () => {
  const writes = [];
  const writer = async (value) => { writes.push(value); };
  const service = createServerlessAdmissionDispatch({ bindings: fixture.bindings, projectDesiredState: writer, recordDispatch: writer, dispatch: writer });
  for (const entry of fixture.cases.filter((entry) => !entry.expected)) {
    for (const method of ['admit', 'dispatch']) {
      await assert.rejects(service[method](entry), { code: 'NAMESPACE_BINDING_UNAVAILABLE', message: 'No namespace binding is available for this execution.' });
    }
  }
  assert.deepEqual(writes, []);
  const disabled = createServerlessAdmissionDispatch({ projectDesiredState: writer, recordDispatch: writer, dispatch: writer });
  await assert.rejects(disabled.dispatch({ identity, revision }), { code: 'NAMESPACE_BINDING_UNAVAILABLE' });
  assert.deepEqual(writes, []);
});

test('caller, manifest, guest and invocation namespaces cannot affect placement', async () => {
  const writes = [];
  const writer = async (value) => { writes.push(value); return value; };
  const service = createServerlessAdmissionDispatch({ bindings: fixture.bindings, projectDesiredState: writer, recordDispatch: writer, dispatch: writer });
  for (const namespace of ['default', 'falcone', 'kube-system', 'unmapped']) {
    const request = { identity, revision: { ...revision, namespace, manifest: { metadata: { namespace } } }, namespace, parameters: { namespace, guest: { namespace } } };
    await service.admit(request);
    await service.dispatch(request);
  }
  assert.equal(writes.length, 12);
  assert.ok(writes.every((write) => write.namespace === 'workers-a-python'));
});

test('OCI absence refuses OCI but preserves Wasm resolution', () => {
  const resolver = createNamespaceResolver(fixture.bindings);
  const tenant = { tenantId: 'tenant-b' };
  assert.equal(resolver.resolve(tenant, revision), 'workers-b-python');
  assert.throws(() => resolver.resolve(tenant, { ...revision, runtime_mode: 'oci' }), { code: 'NAMESPACE_BINDING_UNAVAILABLE' });
  assert.equal(resolver.resolve(identity, { ...revision, runtime_mode: 'oci' }), 'oci-a');
  assert.throws(() => resolver.resolve({}, revision), { code: 'NAMESPACE_BINDING_UNAVAILABLE' });
});

test('configuration rejects cross-tenant collisions, duplicates and invalid namespace names', () => {
  assert.throws(() => createNamespaceResolver(fixture.collision), /multiple tenants/);
  const poolCollision = structuredClone(fixture.bindings);
  poolCollision.tenants[1].pools[0].namespace = poolCollision.tenants[0].pools[0].namespace;
  assert.throws(() => createNamespaceResolver(poolCollision), /multiple tenants/);
  const bindings = structuredClone(fixture.bindings);
  bindings.tenants.push(bindings.tenants[0]);
  assert.throws(() => createNamespaceResolver(bindings), /Duplicate tenant/);
  bindings.tenants.pop();
  bindings.tenants[0].pools.push(bindings.tenants[0].pools[0]);
  assert.throws(() => createNamespaceResolver(bindings), /Duplicate profile/);
  bindings.tenants[0].pools.pop();
  bindings.tenants[0].pools[0].namespace = 'invalid/name';
  assert.throws(() => createNamespaceResolver(bindings), /Invalid/);
});

test('resolution snapshots configuration and never consults labels', () => {
  const bindings = structuredClone(fixture.bindings);
  const resolver = createNamespaceResolver(bindings);
  bindings.tenants[0].pools[0].namespace = 'kube-system';
  const verified = { ...identity, get labels() { throw new Error('labels consulted'); } };
  assert.equal(resolver.resolve(verified, revision), 'workers-a-python');
});
