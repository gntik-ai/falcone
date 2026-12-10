import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { loadRoutes, matchRoute } from '../../apps/control-plane/route-table.mjs';
import { routes as seedRoutes } from '../../apps/control-plane/routes.mjs';

test('scheduled plan-enforcement fixtures reach control-plane plan write routes', async (t) => {
  const { ALL_TEST_PLANS } = await import('../integration/plan-enforcement/config/test-plans.mjs');
  const runtimeRoutes = JSON.parse(readFileSync(
    new URL('../../apps/control-plane/route-map.runtime.json', import.meta.url),
    'utf8',
  ));
  const routes = loadRoutes(runtimeRoutes, seedRoutes);

  // Stub Keycloak and action execution. The real control-plane matcher decides
  // whether each request from the scheduled fixture reaches a write route.
  const planSlugs = [];
  let planCreateStatus = 201;
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const { pathname } = new URL(url);
    if (method === 'POST' && pathname.endsWith('/protocol/openid-connect/token')) {
      return Response.json({ access_token: 'offline-fixture', expires_in: 60 });
    }
    const matched = matchRoute(routes, method, pathname);
    if (!matched) return new Response(null, { status: 404 });
    if (method === 'POST' && pathname === '/v1/plans') {
      if (planCreateStatus === 204) return new Response(null, { status: 204 });
      const { slug } = JSON.parse(body);
      planSlugs.push(slug);
      return Response.json({ id: `${slug}-id`, status: 'draft' }, { status: 201 });
    }
    return Response.json({});
  });

  const { ensureTestPlans } = await import('../integration/plan-enforcement/helpers/plan-factory.mjs');
  await assert.doesNotReject(ensureTestPlans, 'scheduled suite should be able to ensure its test plans');
  assert.deepEqual(planSlugs, ALL_TEST_PLANS.map(({ slug }) => slug));

  planCreateStatus = 204;
  await assert.rejects(ensureTestPlans, /Failed to ensure plan "test-starter": HTTP 204/);
});

test('plan-enforcement factories send the current control-plane request contracts', async (t) => {
  const { randomUUID } = await import('node:crypto');
  const { ALL_TEST_PLANS } = await import('../integration/plan-enforcement/config/test-plans.mjs');
  const { env } = await import('../integration/plan-enforcement/config/test-env.mjs');
  const { ensureTestPlans, assignPlan } = await import('../integration/plan-enforcement/helpers/plan-factory.mjs');
  const { createTestTenant, deleteTestTenant } = await import('../integration/plan-enforcement/helpers/tenant-factory.mjs');
  const { createWorkspace, setSubQuota, deleteWorkspace } = await import('../integration/plan-enforcement/helpers/workspace-factory.mjs');
  const { createOverride, revokeAllOverrides } = await import('../integration/plan-enforcement/helpers/override-factory.mjs');
  const { createDatabase, createKafkaTopic } = await import('../integration/plan-enforcement/helpers/resource-factory.mjs');
  const { getConsoleCapabilities, getConsoleQuotas } = await import('../integration/plan-enforcement/helpers/console-api-client.mjs');
  const { clearTokenCache, getTenantOwnerToken } = await import('../integration/plan-enforcement/helpers/auth.mjs');
  clearTokenCache();
  t.after(clearTokenCache);
  const routes = loadRoutes(JSON.parse(readFileSync(
    new URL('../../apps/control-plane/route-map.runtime.json', import.meta.url), 'utf8',
  )), seedRoutes);
  const tenantPath = '/v1/tenants/tenant-id';
  const overridePath = `${tenantPath}/quota/overrides`;
  const planPayload = (plan) => ({
    slug: plan.slug,
    displayName: plan.displayName,
    capabilities: plan.capabilities,
    quotaDimensions: Object.fromEntries(
      Object.entries(plan.quotas).map(([key, { limit }]) => [key, limit]),
    ),
  });
  const requests = [
    ...ALL_TEST_PLANS.flatMap((plan) => [
      ['POST', '/v1/plans', planPayload(plan), { id: `${plan.slug}-id`, status: 'draft' }, 201],
      ...Object.entries(plan.quotas).filter(([, quota]) => quota.type === 'soft')
        .map(([key, quota]) => ['PUT', `/v1/plans/${plan.slug}-id/limits/${key}`, {
          value: quota.limit, quotaType: 'soft', graceMargin: quota.graceMargin,
        }]),
      ['POST', `/v1/plans/${plan.slug}-id/lifecycle`, { targetStatus: 'active' }],
    ]),
    ...ALL_TEST_PLANS.flatMap((plan) => [
      ['POST', '/v1/plans', planPayload(plan), { code: 'PLAN_SLUG_CONFLICT' }, 409],
      ['GET', `/v1/plans/${plan.slug}`, undefined, { id: `${plan.slug}-id`, status: 'active' }],
    ]),
    ['POST', '/v1/tenants', { name: 'fixture-tenant' }, { id: 'tenant-id' }, 201],
    ['GET', '/v1/plans/test-starter', undefined, { id: 'test-starter-id' }],
    ['POST', `${tenantPath}/plan`, { planId: 'test-starter-id', assignedBy: env.SUPERADMIN_CLIENT_ID }],
    ['POST', `${tenantPath}/workspaces`, { name: 'fixture-workspace' }, { id: 'ws-id' }, 201],
    ['POST', '/v1/workspace-sub-quotas', {
      tenantId: 'tenant-id', workspaceId: 'ws-id', dimensionKey: 'max_pg_databases', allocatedValue: 1,
    }],
    ['POST', '/v1/workspaces/ws-id/databases', { name: 'test-database' }, { databaseId: 'database-id' }, 201],
    ['POST', '/v1/events/workspaces/ws-id/topics', { name: 'test-kafka_topic' }, { resourceId: 'topic-id' }, 201],
    ['GET', tenantPath, undefined, { slug: 'fixture-tenant', iamRealm: 'tenant-id' }],
    ['POST', `${tenantPath}/users`, {
      roles: ['tenant_owner'], firstName: 'Plan', lastName: 'Owner',
    }, { userId: 'owner-id' }, 201],
    ['POST', overridePath, {
      dimensionKey: 'max_pg_databases', overrideValue: 7, justification: 'Verify quota override',
    }, { overrideId: 'override-id' }, 201],
    ['GET', `${tenantPath}/effective-capabilities`, undefined, { capabilities: { realtime: false } }],
    ['GET', `${tenantPath}/plan/effective-entitlements?include=consumption`, undefined, {
      quantitativeLimits: [{ dimensionKey: 'max_pg_databases', effectiveValue: 7, currentUsage: 1 }],
    }],
    ['GET', overridePath, undefined, { overrides: [{ overrideId: 'override-id' }] }],
    ['DELETE', `${overridePath}/override-id`, { justification: 'Automated test override cleanup' }],
    ['DELETE', '/v1/workspaces/ws-id'],
    ['POST', `${tenantPath}/purge`],
  ];
  const actual = [];
  let ownerCredentials;
  const ownerToken = randomUUID();
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const { origin, pathname, search } = new URL(url);
    if (method === 'POST' && pathname.endsWith('/protocol/openid-connect/token')) {
      assert.equal(origin, new URL(env.KEYCLOAK_URL).origin);
      if (body.get('grant_type') === 'password') {
        assert.equal(pathname, '/realms/tenant-id/protocol/openid-connect/token');
        assert.equal(body.get('client_id'), 'fixture-tenant-app');
        assert.ok(body.get('username') === ownerCredentials?.username);
        assert.ok(body.get('password') === ownerCredentials?.password);
        return Response.json({ access_token: ownerToken, expires_in: 60 });
      }
      assert.equal(pathname, `/realms/${env.KEYCLOAK_REALM}/protocol/openid-connect/token`);
      assert.equal(body.get('grant_type'), 'client_credentials');
      assert.equal(body.get('client_id'), env.SUPERADMIN_CLIENT_ID);
      assert.ok(body.get('client_secret') === env.SUPERADMIN_CLIENT_SECRET);
      return Response.json({ access_token: randomUUID(), expires_in: 60 });
    }
    const expected = requests[actual.length];
    const payload = body === undefined ? undefined : JSON.parse(body);
    if (payload?.password) {
      const { username, password, email, ...profile } = payload;
      assert.ok(email === `${username}@example.test`);
      ownerCredentials = { username, password };
      actual.push([method, pathname + search, profile]);
    } else {
      const name = payload?.name?.replace(/^(test-(?:database|kafka_topic))-[0-9a-f]{8}$/, '$1');
      actual.push([method, pathname + search, name === payload?.name ? payload : { ...payload, name }]);
    }
    if (!matchRoute(routes, method, pathname)) return new Response(null, { status: 404 });
    return Response.json(expected?.[3] ?? {}, { status: expected?.[4] ?? 200 });
  });

  await ensureTestPlans();
  await ensureTestPlans();
  const tenant = await createTestTenant({ name: 'fixture-tenant' });
  await assignPlan(tenant.id, 'test-starter');
  const workspace = await createWorkspace(tenant.id, 'fixture-workspace');
  await setSubQuota(tenant.id, workspace.id, 'max_pg_databases', 1);
  assert.deepEqual(await createDatabase(tenant.id, workspace.id), { id: 'database-id', type: 'database' });
  assert.deepEqual(await createKafkaTopic(tenant.id, workspace.id), { id: 'topic-id', type: 'kafka_topic' });
  assert.ok(await getTenantOwnerToken(tenant.id) === ownerToken);
  assert.deepEqual(await createOverride(tenant.id, {
    dimension: 'max_pg_databases', value: 7, justification: 'Verify quota override',
  }), { id: 'override-id' });
  assert.deepEqual((await getConsoleCapabilities(tenant.id, ownerToken)).body, { realtime: false });
  assert.deepEqual((await getConsoleQuotas(tenant.id, ownerToken)).body, {
    max_pg_databases: { limit: 7, currentUsage: 1 },
  });
  await revokeAllOverrides(tenant.id);
  await deleteWorkspace(tenant.id, workspace.id);
  await deleteTestTenant(tenant.id);
  assert.deepEqual(actual, requests.map(([method, path, body]) => [method, path, body]));
});

test('plan-enforcement suite control-plane reads and writes match registered routes', () => {
  const suites = new URL('../integration/plan-enforcement/suites/', import.meta.url);
  const routes = loadRoutes(JSON.parse(readFileSync(
    new URL('../../apps/control-plane/route-map.runtime.json', import.meta.url), 'utf8',
  )), seedRoutes);
  let matchedCalls = 0;
  for (const file of readdirSync(suites).filter((name) => name.endsWith('.test.mjs'))) {
    const source = readFileSync(new URL(file, suites), 'utf8');
    for (const [, method, path] of source.matchAll(/controlPlaneRequest\(\s*'([A-Z]+)',\s*[`'](\/[^'`]+)[`']/g)) {
      matchedCalls++;
      const samplePath = path.replace(/\$\{[^}]+\}/g, 'fixture-id');
      assert.ok(matchRoute(routes, method, new URL(samplePath, 'http://localhost').pathname),
        `${file}: ${method} ${path}`);
    }
  }
  assert.ok(matchedCalls > 0, 'expected literal control-plane calls in the integration suites');
});
