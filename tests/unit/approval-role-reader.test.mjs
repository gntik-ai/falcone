import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { approvalRoles } from '../../apps/control-plane/approval-roles.mjs';
import { createApprovalRoleReader } from '../../apps/control-plane-executor/src/runtime/approval-role-reader.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';

test('production role reader uses the authenticated control-plane handler over the configured upstream', async t => {
  const route = routes.find(route => route.path === '/internal/approval-roles');
  assert.equal(route.auth, 'authenticated');
  assert.equal(LOCAL_HANDLERS[route.localHandler], approvalRoles);
  let roles = ['reviewer'];
  const identity = { trustKind: 'tenant', tenantId: 'tenant-a', sub: 'subject-a' };
  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, '/internal/approval-roles');
    assert.equal(req.headers.authorization, 'Bearer verified');
    const result = await approvalRoles({ identity }, { async listEffectiveRealmRoles(tenant, subject) {
      assert.deepEqual([tenant, subject], ['tenant-a', 'subject-a']);
      return roles.map(name => ({ name }));
    } });
    res.writeHead(result.statusCode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const reader = createApprovalRoleReader({ upstream: `http://127.0.0.1:${server.address().port}` });
  assert.deepEqual(await reader(identity, 'Bearer verified'), ['reviewer']);
  roles = [];
  assert.deepEqual(await reader(identity, 'Bearer verified'), []);
});

test('the control plane reads no tenant roles for platform subjects and treats missing users as empty', async () => {
  assert.deepEqual((await approvalRoles({ identity: { trustKind: 'platform' } }, { listEffectiveRealmRoles() { assert.fail('platform lookup'); } })).body.roles, []);
  for (const statusCode of [404, 502]) {
    const answer = await approvalRoles({ identity: { trustKind: 'tenant', tenantId: 'a', sub: 'b' } }, { listEffectiveRealmRoles() { throw Object.assign(new Error('lookup'), { statusCode }); } });
    assert.equal(answer.statusCode, statusCode === 404 ? 200 : 503);
  }
});
