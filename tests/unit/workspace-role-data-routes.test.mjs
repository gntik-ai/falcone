// Issue #2397: data routes (upload, download link, event publishing, schema browsing) must give each
// workspace role the result the authorization model states. The real handlers run; S3, Kafka and
// PostgreSQL are replaced by in-memory fakes, so no host is contacted.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import model from '../../packages/internal-contracts/src/authorization-model.json' with { type: 'json' };

process.env.STORAGE_S3_ENDPOINT = 'http://s3.invalid';
process.env.STORAGE_S3_PUBLIC_ENDPOINT = 'http://s3.invalid';

const { STORAGE_HANDLERS } = await import('../../apps/control-plane/storage-handlers.mjs');
const { KAFKA_HANDLERS, __setKafkaHandlersTestHooks, __resetKafkaHandlersTestHooks } =
  await import('../../apps/control-plane/kafka-handlers.mjs');
const { PG_HANDLERS } = await import('../../apps/control-plane/pg-handlers.mjs');
// The same `pg` instance the handler module resolves.
const pg = createRequire(new URL('../../apps/control-plane/pg-handlers.mjs', import.meta.url))('pg');

const TENANT = 'tenant-a';
const WORKSPACE = 'workspace-a';
const BUCKET = 'bucket-a';
const DATABASE = 'wsdb_a';
const TOPIC = 'orders';

const bucketRecord = { id: 'bkt-1', workspace_id: WORKSPACE, tenant_id: TENANT, bucket_name: BUCKET };
const pool = {
  async query(sql) {
    if (/FROM workspace_buckets/i.test(sql)) return { rows: [bucketRecord] };
    if (/FROM pg_database/i.test(sql)) return { rows: [{ datname: DATABASE, owner: 'owner_a' }] };
    return { rows: [] };
  },
};
const pgStore = {
  async databaseWorkspaceMap() {
    return { [DATABASE]: { database_name: DATABASE, workspace_id: WORKSPACE, tenant_id: TENANT } };
  },
};
const kafkaStore = {
  async getWorkspace() { return { id: WORKSPACE, tenant_id: TENANT }; },
  async listTopicsForWorkspace() {
    return [{ id: 'topic-1', workspace_id: WORKSPACE, tenant_id: TENANT, topic_name: TOPIC, physical_topic_name: 'ws.orders' }];
  },
};
const kafka = {
  producer: () => ({
    async connect() {},
    async disconnect() {},
    async send() { return [{ partition: 0, baseOffset: '1' }]; },
  }),
};

const originalFetch = globalThis.fetch;
const originalClient = {
  connect: pg.Client.prototype.connect,
  query: pg.Client.prototype.query,
  end: pg.Client.prototype.end,
};

// Enough of the S3 API for object reads, writes and one multipart session.
async function fakeS3(input, init = {}) {
  const query = new URL(input).searchParams;
  if (query.has('uploads')) return new Response('<UploadId>upload-1</UploadId>', { status: 200 });
  if (query.has('partNumber')) return new Response('', { status: 200, headers: { etag: '"etag-1"' } });
  if (query.has('uploadId') && init.method === 'GET') {
    return new Response('<Part><PartNumber>1</PartNumber><Size>5</Size><ETag>etag-1</ETag></Part><IsTruncated>false</IsTruncated>', { status: 200 });
  }
  return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', { status: 200 });
}

before(async () => {
  globalThis.fetch = fakeS3;
  pg.Client.prototype.connect = async () => {};
  pg.Client.prototype.query = async () => ({ rows: [] });
  pg.Client.prototype.end = async () => {};
  await __setKafkaHandlersTestHooks({ kafka, store: kafkaStore });
});

after(async () => {
  globalThis.fetch = originalFetch;
  Object.assign(pg.Client.prototype, originalClient);
  await __resetKafkaHandlersTestHooks();
});

// A tenant developer who holds one workspace role in one workspace, as in the report.
function identityFor(role) {
  return {
    sub: `user-${role}`,
    tenantId: TENANT,
    workspaceId: WORKSPACE,
    workspaceIds: [WORKSPACE],
    actorType: ['workspace_admin', 'workspace_owner'].includes(role) ? 'workspace_admin' : 'tenant_member',
    roles: ['tenant_developer', role],
  };
}

const objectRoute = (handler, { params, body } = {}) => (identity) => STORAGE_HANDLERS[handler]({
  identity, pool,
  params: { bucketId: BUCKET, objectKey: 'report.txt', ...params },
  body,
});
const content = () => ({ contentBase64: Buffer.from('hello').toString('base64'), contentType: 'text/plain' });

const routes = [
  {
    name: 'downloads a file directly',
    action: 'bucket.read',
    success: 200,
    call: objectRoute('storageGetObject'),
  },
  {
    name: 'creates an upload link for a file',
    action: 'bucket.write',
    success: 200,
    call: objectRoute('storagePresignObject', { body: { operation: 'upload' } }),
  },
  {
    name: 'starts a multipart upload',
    action: 'bucket.write',
    success: 201,
    call: objectRoute('storageMultipartInitiate', { body: { contentType: 'text/plain' } }),
  },
  {
    name: 'uploads a part',
    action: 'bucket.write',
    success: 200,
    call: objectRoute('storageMultipartUploadPart', { params: { uploadId: 'upload-1', partNumber: '1' }, body: content() }),
  },
  {
    name: 'completes a multipart upload',
    action: 'bucket.write',
    success: 200,
    call: objectRoute('storageMultipartComplete', { params: { uploadId: 'upload-1' }, body: { parts: [{ partNumber: 1, etag: 'etag-1' }] } }),
  },
  {
    name: 'aborts a multipart upload',
    action: 'bucket.write',
    success: 200,
    call: objectRoute('storageMultipartAbort', { params: { uploadId: 'upload-1' } }),
  },
  {
    name: 'uploads a file to a bucket',
    action: 'bucket.write',
    success: 201,
    call: (identity) => STORAGE_HANDLERS.storagePutObject({
      identity, pool,
      params: { bucketId: BUCKET, objectKey: 'report.txt' },
      body: { contentBase64: Buffer.from('hello').toString('base64'), contentType: 'text/plain' },
    }),
  },
  {
    name: 'creates a download link for a file',
    action: 'bucket.read',
    success: 200,
    call: (identity) => STORAGE_HANDLERS.storagePresignObject({
      identity, pool,
      params: { bucketId: BUCKET, objectKey: 'report.txt' },
      body: { operation: 'download' },
    }),
  },
  {
    name: 'publishes an event',
    action: 'topic.publish',
    success: 202,
    call: (identity) => KAFKA_HANDLERS.eventsWorkspaceTopicPublish({
      identity, pool,
      params: { workspaceId: WORKSPACE, topic: TOPIC },
      body: { payload: { id: 1 } },
    }),
  },
  {
    name: 'browses the schemas of a listed database',
    action: 'database.read',
    success: 200,
    call: async (identity) => {
      const ctx = { identity, pool, store: pgStore };
      const list = await PG_HANDLERS.pgListDatabases({ ...ctx, params: {} });
      assert.ok(list.body.items.some((item) => item.databaseName === DATABASE),
        `the database must be listed before it is opened: ${JSON.stringify(list.body)}`);
      return PG_HANDLERS.pgListSchemas({ ...ctx, params: { db: DATABASE } });
    },
  },
];

// The effective grant: the action itself, or the admin action that covers reading. Every other
// action is refused, whether the matrix lists it as denied or leaves it unstated.
const READ_GRANTED_BY = { 'bucket.read': 'bucket.admin', 'database.read': 'database.admin' };

for (const { role, allowed_actions: allowedActions } of model.permission_matrix.workspace) {
  describe(`${role} on the workspace data routes`, () => {
    for (const route of routes) {
      const granted = allowedActions.includes(route.action) || allowedActions.includes(READ_GRANTED_BY[route.action]);
      test(`${granted ? 'is allowed' : 'is refused'}: ${route.name} (${route.action})`, async () => {
        const result = await route.call(identityFor(role));
        const actual = `got ${result.statusCode} ${result.body?.code ?? ''} ${result.body?.message ?? ''}`;
        if (granted) {
          assert.equal(result.statusCode, route.success,
            `the model grants ${route.action} to ${role}, expected ${route.success}; ${actual}`);
        } else {
          assert.ok([403, 404].includes(result.statusCode),
            `the model does not grant ${route.action} to ${role}, expected a refusal; ${actual}`);
        }
      });
    }
  });
}
