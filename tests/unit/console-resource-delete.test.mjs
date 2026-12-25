// DELETE of one topic and one registered function (#2306, #2264).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

import { KAFKA_HANDLERS, __resetKafkaHandlersTestHooks, __setKafkaHandlersTestHooks } from '../../apps/control-plane/kafka-handlers.mjs';
import { LOCAL_HANDLERS } from '../../apps/control-plane/b-handlers.mjs';
import * as store from '../../apps/control-plane/tenant-store.mjs';
import { auditEventForRoute, recordRouteAudit, validateRouteAuditCoverage } from '../../apps/control-plane/audit-writer.mjs';
import { queryAuditEvents } from '../../apps/control-plane/audit-store.mjs';
import { routes } from '../../apps/control-plane/routes.mjs';
import { loadRoutes, matchRoute } from '../../apps/control-plane/route-table.mjs';

const runtime = JSON.parse(readFileSync(new URL('../../apps/control-plane/route-map.runtime.json', import.meta.url), 'utf8'));
const table = loadRoutes(runtime, routes);
const routeFor = (method, path) => matchRoute(table, method, path).route;

test.afterEach(async () => { await __resetKafkaHandlersTestHooks(); });

const owner = (tenantId = 'ten_1') => ({ sub: `owner-${tenantId}`, actorType: 'tenant_owner', roles: ['tenant_owner'], tenantId });
const viewer = { sub: 'viewer', actorType: 'tenant_viewer', roles: ['tenant_viewer'], tenantId: 'ten_1', workspaceIds: ['ws_1'] };
const sibling = { sub: 'sibling', actorType: 'workspace_admin', roles: ['workspace_admin'], tenantId: 'ten_1', workspaceIds: ['ws_2'] };
const internal = { sub: 'root', actorType: 'superadmin', roles: ['superadmin'] };

const topicRow = { id: 'res_topic_1', workspace_id: 'ws_1', tenant_id: 'ten_1', topic_name: 'orders', physical_topic_name: 'evt.ws_1.orders', partitions: 1 };

// A broker that really holds topic names, so "the topic no longer exists" is observable.
function fakeBroker({ topics = [topicRow.physical_topic_name], deleteError } = {}) {
  const live = new Set(topics);
  const admin = {
    async connect() {}, async disconnect() {},
    async deleteTopics({ topics: names }) {
      if (deleteError) throw deleteError;
      for (const name of names) {
        if (!live.delete(name)) throw Object.assign(new Error('This server does not host this topic-partition'), { type: 'UNKNOWN_TOPIC_OR_PARTITION', code: 3 });
      }
    },
  };
  return { live, kafka: { admin: () => admin } };
}

async function deleteTopic({ identity = owner(), topicId = topicRow.id, broker = fakeBroker() } = {}) {
  const removed = [];
  await __setKafkaHandlersTestHooks({
    kafka: broker.kafka,
    store: {
      getTopicByResourceId: async (_pool, id) => (id === topicRow.id ? topicRow : null),
      deleteTopicRecord: async (_pool, scope) => { removed.push(scope); return true; },
    },
  });
  const result = await KAFKA_HANDLERS.eventsDeleteTopic({ pool: {}, identity, params: { topicId } });
  return { result, removed, broker };
}

test('delete routes resolve to their handlers and declare an audit type', () => {
  validateRouteAuditCoverage(routes);
  const topic = routeFor('DELETE', '/v1/events/topics/res_topic_1');
  assert.equal(topic.localHandler, 'eventsDeleteTopic');
  assert.equal(topic.audit, 'workspace.events.topic.delete');
  const fn = routeFor('DELETE', '/v1/workspaces/ws_1/functions/fn_1');
  assert.equal(fn.localHandler, 'unregisterFunction');
  assert.equal(fn.audit, 'workspace.function.unregister');
  assert.equal(LOCAL_HANDLERS.eventsDeleteTopic, KAFKA_HANDLERS.eventsDeleteTopic);
});

test('topic delete removes the Kafka topic and its mapping, and names the topic in the audit event', async () => {
  const { result, removed, broker } = await deleteTopic();
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { resourceId: 'res_topic_1', topicName: 'orders', deleted: true });
  assert.equal(broker.live.has('evt.ws_1.orders'), false);
  assert.deepEqual(removed, [{ id: 'res_topic_1', workspaceId: 'ws_1', tenantId: 'ten_1' }]);
  const event = auditEventForRoute(routeFor('DELETE', '/v1/events/topics/res_topic_1'), { identity: internal, params: { topicId: 'res_topic_1' } }, result);
  assert.equal(event.outcome, 'succeeded');
  assert.equal(event.tenantId, 'ten_1');
  assert.equal(event.workspaceId, 'ws_1');
  assert.equal(event.newState.resourceId, 'res_topic_1');
});

test('topic delete completes when the broker no longer has the topic', async () => {
  const { result, removed } = await deleteTopic({ broker: fakeBroker({ topics: [] }) });
  assert.equal(result.statusCode, 200);
  assert.equal(removed.length, 1);
});

test('topic delete keeps the mapping when Kafka fails', async () => {
  const { result, removed, broker } = await deleteTopic({ broker: fakeBroker({ deleteError: new Error('broker down') }) });
  assert.equal(result.statusCode, 502);
  assert.equal(result.body.code, 'TOPIC_DELETE_FAILED');
  assert.equal(removed.length, 0);
  assert.equal(broker.live.size, 1);
});

for (const [name, options, status] of [
  ['a missing resource', { topicId: 'res_missing' }, 404],
  ['a caller without write permission', { identity: viewer }, 403],
  ['another tenant', { identity: owner('ten_2') }, 404],
  ['a sibling workspace member', { identity: sibling }, 404],
]) {
  test(`topic delete refuses ${name} without touching Kafka or the mapping`, async () => {
    const { result, removed, broker } = await deleteTopic(options);
    assert.equal(result.statusCode, status);
    assert.equal(removed.length, 0);
    assert.equal(broker.live.size, 1);
  });
}

async function deleteFunction({ identity = owner(), workspaceId = 'ws_1', functionId = 'fn_1' } = {}) {
  const rows = [{ id: 'fn_1', name: 'hello', workspaceId: 'ws_1', tenantId: 'ten_1' }];
  const fake = {
    getWorkspace: async (_pool, id) => (['ws_1', 'ws_2'].includes(id) ? { id, tenant_id: 'ten_1' } : null),
    getTenant: async () => ({ id: 'ten_1', iam_realm: 'realm' }),
    deleteFunction: async (_pool, scope) => {
      const index = rows.findIndex((row) => row.id === scope.id && row.workspaceId === scope.workspaceId && row.tenantId === scope.tenantId);
      return index < 0 ? null : rows.splice(index, 1)[0];
    },
  };
  const result = await LOCAL_HANDLERS.unregisterFunction({ pool: {}, store: fake, identity, params: { workspaceId, functionId } });
  return { result, rows };
}

test('function delete removes the registration and names it in the audit event', async () => {
  const { result, rows } = await deleteFunction();
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, { functionId: 'fn_1', name: 'hello', deleted: true });
  assert.equal(rows.length, 0);
  const event = auditEventForRoute(routeFor('DELETE', '/v1/workspaces/ws_1/functions/fn_1'), { identity: internal, params: {} }, result);
  assert.equal(event.actionType, 'workspace.function.unregister');
  assert.equal(event.tenantId, 'ten_1');
  assert.equal(event.newState.resourceId, 'fn_1');
});

for (const [name, options, status] of [
  ['a missing resource', { functionId: 'fn_missing' }, 404],
  ['a missing workspace', { workspaceId: 'ws_missing' }, 404],
  ['a function of a sibling workspace', { workspaceId: 'ws_2' }, 404],
  ['a sibling workspace member', { identity: sibling }, 403],
  ['a caller without write permission', { identity: viewer }, 403],
  ['another tenant', { identity: owner('ten_2') }, 403],
]) {
  test(`function delete refuses ${name}`, async () => {
    const { result, rows } = await deleteFunction(options);
    assert.equal(result.statusCode, status);
    assert.equal(rows.length, 1);
  });
}

test('PostgreSQL: delete removes rows from lists and usage counts, stays in scope and is audited', { skip: !process.env.DATABASE_URL && 'PostgreSQL unavailable' }, async () => {
  const schema = `delete_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${schema}` });
  try {
    await store.ensureSchema(pool);
    await pool.query("INSERT INTO tenants (id, slug, display_name, iam_realm) VALUES ('ten_1','one','One','realm')");
    for (const id of ['ws_1', 'ws_2']) await store.insertWorkspace(pool, { id, tenantId: 'ten_1', slug: id, displayName: id });
    for (const id of ['ws_1', 'ws_2']) {
      await store.insertTopic(pool, { id: `res_${id}`, workspaceId: id, tenantId: 'ten_1', topicName: 'orders', physicalTopicName: `evt.${id}.orders`, partitions: 1 });
      await store.insertFunction(pool, { id: `fn_${id}`, workspaceId: id, tenantId: 'ten_1', name: 'hello', runtime: 'nodejs:20', handler: 'main', sourceRef: null, createdBy: 'owner' });
    }
    assert.equal(await store.countTenantTopics(pool, 'ten_1'), 2);
    assert.equal(await store.countTenantFunctions(pool, 'ten_1'), 2);
    assert.equal(await store.deleteFunction(pool, { id: 'fn_ws_2', workspaceId: 'ws_1', tenantId: 'ten_1' }), null);
    assert.equal(await store.deleteTopicRecord(pool, { id: 'res_ws_2', workspaceId: 'ws_1', tenantId: 'ten_1' }), false);

    const broker = fakeBroker({ topics: ['evt.ws_1.orders', 'evt.ws_2.orders'] });
    await __setKafkaHandlersTestHooks({ kafka: broker.kafka });
    for (const [url, handler, params] of [
      ['/v1/events/topics/res_ws_1', 'eventsDeleteTopic', { topicId: 'res_ws_1' }],
      ['/v1/workspaces/ws_1/functions/fn_ws_1', 'unregisterFunction', { workspaceId: 'ws_1', functionId: 'fn_ws_1' }],
    ]) {
      const ctx = { pool, identity: owner(), params };
      const result = await LOCAL_HANDLERS[handler](ctx);
      assert.equal(result.statusCode, 200);
      assert.ok(await recordRouteAudit(pool, routeFor('DELETE', url), ctx, result, `corr-${handler}`));
    }

    assert.deepEqual([...broker.live], ['evt.ws_2.orders']);
    assert.deepEqual(await store.listTopicsForWorkspace(pool, 'ws_1'), []);
    assert.equal((await store.listFunctions(pool, 'ws_1')).total, 0);
    assert.equal(await store.countTenantTopics(pool, 'ten_1'), 1);
    assert.equal(await store.countTenantFunctions(pool, 'ten_1'), 1);
    const events = JSON.stringify(await queryAuditEvents(pool, { tenantId: 'ten_1', workspaceId: 'ws_1' }));
    assert.match(events, /workspace\.events\.topic\.delete/);
    assert.match(events, /workspace\.function\.unregister/);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
