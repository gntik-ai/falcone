// fix-mongo-document-id-objectid-coercion (#495): a document inserted without an explicit
// `_id` is stored with a BSON ObjectId, but the by-id handlers query `{_id: "<hex>"}` as a
// plain string, which never matches — so get/update/replace/delete by id silently no-op.
// `coerceDocumentIdFilter` widens a 24-hex `_id` to match EITHER the ObjectId or the string,
// while preserving the tenant predicate the adapter merged in and leaving non-ObjectId ids
// untouched (string fallback). Pure unit test — no Mongo driver connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { coerceDocumentIdFilter } from '../../apps/control-plane-executor/src/runtime/mongo-data-executor.mjs';

const HEX = 'a1b2c3d4e5f6a1b2c3d4e5f6'; // 24-char hex → valid ObjectId

test('a 24-hex _id is widened to match the ObjectId OR the raw string', () => {
  const out = coerceDocumentIdFilter({ tenantId: 'ten-a', _id: HEX });
  assert.equal(out.tenantId, 'ten-a', 'tenant predicate is preserved');
  assert.equal(out._id, undefined, 'the bare string _id is replaced by the $or');
  assert.ok(Array.isArray(out.$or) && out.$or.length === 2, 'matches both id forms');
  assert.ok(out.$or[0]._id instanceof ObjectId, 'first branch is a real ObjectId');
  assert.equal(out.$or[0]._id.toHexString(), HEX, 'ObjectId carries the requested hex');
  assert.equal(out.$or[1]._id, HEX, 'string fallback retained for custom hex-string ids');
});

test('rewrites the _id branch nested inside the adapter $and (real filter shape)', () => {
  // mergeFilters({tenantId}, {_id}) → {$and:[{tenantId},{_id}]} — the _id is NOT top-level.
  const out = coerceDocumentIdFilter({ $and: [{ tenantId: 'ten-a' }, { _id: HEX }] });
  assert.deepEqual(out.$and[0], { tenantId: 'ten-a' }, 'tenant clause untouched');
  assert.ok(Array.isArray(out.$and[1].$or), 'the _id clause became an $or');
  assert.ok(out.$and[1].$or[0]._id instanceof ObjectId);
  assert.equal(out.$and[1].$or[1]._id, HEX);
});

test('a non-ObjectId _id is left untouched (string fallback)', () => {
  const filter = { tenantId: 'ten-a', _id: 'a1' };
  assert.deepEqual(coerceDocumentIdFilter(filter), filter);
});

test('a filter without _id is returned unchanged', () => {
  const filter = { tenantId: 'ten-a', body: { $eq: 'x' } };
  assert.deepEqual(coerceDocumentIdFilter(filter), filter);
});

test('the tenant scope is never widened — only the _id match is', () => {
  // The $or wraps ONLY the _id, so the result is `tenantId=A AND (_id=oid OR _id=hex)`.
  const out = coerceDocumentIdFilter({ tenantId: 'ten-a', workspaceId: 'ws-a', _id: HEX });
  assert.equal(out.tenantId, 'ten-a');
  assert.equal(out.workspaceId, 'ws-a');
  assert.ok(out.$or.every((branch) => Object.keys(branch).length === 1 && '_id' in branch));
});

test('null / non-object filters pass through safely', () => {
  assert.equal(coerceDocumentIdFilter(null), null);
  assert.equal(coerceDocumentIdFilter(undefined), undefined);
});

test('Mongo executor forwards cancellation to the driver while retaining tenant filtering', async t => {
  const { MongoClient } = await import('mongodb');
  const { createMongoExecutor } = await import('../../apps/control-plane-executor/src/runtime/mongo-data-executor.mjs');
  const controller = new AbortController();
  let receivedSignal, filter;
  const cursor = { sort() { return this; }, limit() { return this; }, async toArray() { return []; } };
  t.mock.method(MongoClient.prototype, 'connect', async function () { return this; });
  t.mock.method(MongoClient.prototype, 'db', () => ({ collection: () => ({
    find(query, options) { filter = query; receivedSignal = options.signal; return cursor; },
  }) }));
  const executor = createMongoExecutor({ resolveUri: async () => 'mongodb://localhost/test' });
  await executor.executeMongoData({ operation: 'list', databaseName: 'test', collectionName: 'records',
    workspaceId: 'ws_a', identity: { tenantId: 'tenant_a', workspaceId: 'ws_a' }, signal: controller.signal });
  assert.equal(receivedSignal, controller.signal);
  assert.ok(JSON.stringify(filter).includes('tenant_a'));
  controller.abort();
  assert.equal(receivedSignal.aborted, true);
});

test('upserts keep a fixed id even when the compatibility filter widens a hex id', async () => {
  const { createMongoExecutor } = await import('../../apps/control-plane-executor/src/runtime/mongo-data-executor.mjs');
  let update, replacement, existing = null;
  const collection = {
    async updateOne(_filter, value) { update = value; return { matchedCount: 0, modifiedCount: 0, upsertedId: value.$setOnInsert._id }; },
    async findOne() { return existing; },
    async replaceOne(_filter, value) { replacement = value; return { matchedCount: existing ? 1 : 0, modifiedCount: 0, upsertedId: existing ? null : value._id }; },
  };
  const executor = createMongoExecutor({ resolveUri: async () => 'mongodb://test', client: { db: () => ({ collection: () => collection }) } });
  const params = { databaseName: 'documents', collectionName: 'records', workspaceId: 'ws_a', documentId: HEX, identity: { tenantId: 'tenant_a', workspaceId: 'ws_a' } };
  assert.equal((await executor.executeMongoData({ ...params, operation: 'update', payload: { upsert: true, update: { $set: { value: 1 } } } })).upsertedId, HEX);
  assert.deepEqual(update.$setOnInsert, { _id: HEX, tenantId: 'tenant_a', workspaceId: 'ws_a' });
  assert.equal((await executor.executeMongoData({ ...params, operation: 'replace', payload: { upsert: true, document: { value: 2 } } })).upsertedId, HEX);
  assert.equal(replacement._id, HEX);
  existing = { _id: new ObjectId(HEX) };
  await executor.executeMongoData({ ...params, operation: 'replace', payload: { upsert: true, document: { value: 3 } } });
  assert.equal(replacement._id, existing._id);
});

for (const [operation, code, expectedCode, statusCode] of [
  ['update', 14, 'MONGO_QUERY_REJECTED', 400],
  ['update', 66, 'MONGO_QUERY_REJECTED', 400],
  ['insert', 121, 'MONGO_QUERY_REJECTED', 400],
  ['list', 2, 'MONGO_QUERY_REJECTED', 400],
  ['list', 51091, 'MONGO_QUERY_REJECTED', 400],
  ['insert', 11000, 'MONGO_CONFLICT', 409],
  ['update', 50, 'MONGO_ERROR', 500],
  ['update', 'ECONNRESET', 'MONGO_ERROR', 500],
  ['update', 999999, 'MONGO_ERROR', 500],
]) test(`Mongo executor classifies ${operation} driver error ${code}`, async () => {
  const { createMongoExecutor } = await import('../../apps/control-plane-executor/src/runtime/mongo-data-executor.mjs');
  const reject = () => { throw Object.assign(new Error('private driver details'), { code }); };
  const executor = createMongoExecutor({ client: { db: () => ({ collection: () => ({
    updateOne: reject, insertOne: reject, find: reject,
  }) }) } });
  await assert.rejects(executor.executeMongoData({ operation, databaseName: 'documents', collectionName: 'records',
    workspaceId: 'ws_a', identity: { tenantId: 'tenant_a', workspaceId: 'ws_a' },
    documentId: 'fixed', payload: { document: { value: 'text' }, update: { $inc: { count: 1 } } },
  }), error => error.code === expectedCode && error.statusCode === statusCode && !error.message.includes('private driver details'));
});
