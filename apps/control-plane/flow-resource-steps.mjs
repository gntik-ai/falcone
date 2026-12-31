import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mongoClient } from './mongo-handlers.mjs';
import { authorizeFlowRun } from './flow-run-authority.mjs';
import * as store from './tenant-store.mjs';
import { STORAGE_HANDLERS, putAuthorizedObject } from './storage-handlers.mjs';
import { publishAuthorizedTopic } from './kafka-handlers.mjs';
// The image flattens control-plane modules into /app and keeps shared modules in /repo.
const mongoContract = '/repo/packages/internal-contracts/src/flow-mongo.mjs';
const { FLOW_MONGO_OPERATIONS, canRepeatMongoQuery, hasDocumentDatabase, MONGO_UNAVAILABLE_MESSAGE } = await import(existsSync(mongoContract)
  ? mongoContract : new URL('../../packages/internal-contracts/src/flow-mongo.mjs', import.meta.url).href);

function assertPayloadSize(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
}

const refusal = (statusCode, code, retryable = false) => ({ statusCode, body: { code, message: code, retryable } });
function parse(raw) {
  try {
    const body = JSON.parse(raw);
    const { operationId, attemptId, params, attempt = 1, ...extra } = body;
    if (!Number.isSafeInteger(attempt) || attempt < 1 || Object.keys(extra).length || ![operationId, attemptId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
      || !params || typeof params !== 'object' || Array.isArray(params)) return null;
    return { operationId, attemptId, params, attempt };
  } catch { return null; }
}

async function resourceStep(ctx, type) {
  const authority = await authorizeFlowRun(ctx, parse, 'The body must be {operationId, attemptId, params}.');
  if (authority.statusCode) return authority;
  const { claims: { tenantId, workspaceId, runId }, flowId, request } = authority;
  const principal = `flow:${authority.rootFlowId}`;
  const { params, operationId, attemptId } = request;
  let resourceId;
  const audited = answer => ({ ...answer, auditActor: principal, auditScope: { tenantId, workspaceId, ...(resourceId ? { resourceId } : {}) },
    flowAudit: { ...(flowId ? { flowId } : { rootFlowId: authority.rootFlowId }), runId: authority.actualRunId, ...(authority.actualRunId !== runId ? { rootRunId: runId } : {}), operationId, attemptId, stepType: type === 'mongo.query' ? 'db.query' : type, ...(resourceId ? { resourceId } : {}) } });
  try {
    assertPayloadSize({ params }, 'input');
    const identity = { tenantId, workspaceId, workspaceIds: [workspaceId], sub: principal, actorType: 'service_account', roles: ['workspace_service_account'] };
    const base = { ...ctx, identity, rawBody: undefined, rawBodyIsBinary: false, contentType: 'application/json', query: {}, req: { headers: {} } };
    let answer;
    if (type === 'mongo.query') {
      if (!hasDocumentDatabase(ctx.env ?? process.env)) return audited({ statusCode: 422, body: { code: 'NATIVE_MONGO_UNAVAILABLE', message: MONGO_UNAVAILABLE_MESSAGE, retryable: false } });
      if ((params.tenantId !== undefined && params.tenantId !== tenantId) || (params.workspaceId !== undefined && params.workspaceId !== workspaceId)) return audited(refusal(403, 'FORBIDDEN'));
      if (!FLOW_MONGO_OPERATIONS.includes(params.operation)) return audited(refusal(400, 'UNSUPPORTED_OPERATION'));
      resourceId = `${params.databaseName}/${params.collectionName}`;
      const repeatable = canRepeatMongoQuery(params);
      // Only a durable reservation indicates that an earlier request may have written.
      let repeated = false;
      if (!['list', 'get'].includes(params.operation)) {
        const scope = [tenantId, workspaceId, authority.actualRunId, operationId];
        const fingerprint = createHash('sha256').update(JSON.stringify(params)).digest('hex');
        const reservation = await ctx.pool.query(`INSERT INTO public.flow_mongo_operations
          (tenant_id, workspace_id, run_id, operation_id, fingerprint) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT DO NOTHING RETURNING operation_id`, [...scope, fingerprint]);
        if (!reservation.rows.length) {
          repeated = true;
          const previous = await ctx.pool.query(`SELECT fingerprint FROM public.flow_mongo_operations
            WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND operation_id=$4`, scope);
          if (previous.rows[0]?.fingerprint !== fingerprint) return audited(refusal(409, 'MONGO_CONFLICT'));
        }
      }
      if (repeated && !repeatable) return audited(refusal(409, 'MONGO_OUTCOME_UNKNOWN'));
      const runtime = '/repo/apps/control-plane-executor/src/runtime/mongo-data-executor.mjs';
      const { createMongoExecutor } = await import(existsSync(runtime) ? runtime : new URL('../control-plane-executor/src/runtime/mongo-data-executor.mjs', import.meta.url).href);
      const executor = createMongoExecutor({ client: ctx.mongoClient ?? await mongoClient() });
      const payload = { ...(params.payload ?? params.values ?? {}) };
      const derived = params.operation === 'insert' && payload.document && typeof payload.document === 'object' && !Array.isArray(payload.document) && !Object.hasOwn(payload.document, '_id');
      if (derived) payload.document = { ...payload.document, _id: `flow:${createHash('sha256').update(JSON.stringify([tenantId, workspaceId, authority.actualRunId, operationId])).digest('hex')}` };
      const query = { operation: params.operation, databaseName: params.databaseName, collectionName: params.collectionName,
        documentId: params.documentId, filter: params.filter, projection: params.projection, sort: params.sort, page: params.page,
        payload, workspaceId, identity: { tenantId, workspaceId } };
      let result;
      try {
        result = await executor.executeMongoData(query);
      } catch (error) {
        if (error.code === 'MONGO_CONFLICT' && derived) {
          const existing = await executor.executeMongoData({ ...query, operation: 'get', documentId: payload.document._id, filter: {}, projection: undefined });
          if (!existing.found) return audited(refusal(409, 'MONGO_CONFLICT'));
          if (!repeated) return audited(refusal(409, 'MONGO_CONFLICT'));
          result = { item: existing.item, insertedId: existing.item._id };
        } else {
          const unknown = error.statusCode >= 500;
          return audited({ statusCode: error.statusCode ?? 502, body: {
            code: unknown ? 'MONGO_OUTCOME_UNKNOWN' : error.code === 'MONGO_CONFLICT' ? error.code : 'MONGO_QUERY_REJECTED',
            message: unknown ? 'The document operation outcome is unknown' : error.message,
            retryable: unknown && repeatable } });
        }
      }
      if (repeated && ['update', 'replace'].includes(params.operation) && result.matched === 0 && !result.upsertedId) return audited(refusal(409, 'MONGO_OUTCOME_UNKNOWN'));
      answer = { statusCode: 200, body: { status: 'success', result } };
    } else if (type === 'events.publish') {
      const topics = await (ctx.store ?? store).listTopicsForWorkspace(ctx.pool, workspaceId);
      const topic = topics.find(t => t.tenant_id === tenantId && t.workspace_id === workspaceId && (t.id === params.topic || t.topic_name === params.topic));
      if (!topic) return audited(refusal(404, 'TOPIC_NOT_FOUND'));
      resourceId = topic.id;
      if (!Array.isArray(params.messages) || !params.messages.length || params.messages.some(m => !m || m.value == null)) return audited(refusal(400, 'EMPTY_PUBLISH'));
      const chain = (await ctx.pool.query('SELECT chain_length FROM flow_event_run_chains WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3', [tenantId, workspaceId, runId])).rows[0];
      const flowChainLength = chain?.chain_length ?? 0;
      for (const message of params.messages) {
        answer = await publishAuthorizedTopic({ ...base, flowChainLength, body: { key: message.key, value: message.value } }, topic);
        if (answer.statusCode >= 400) return audited({ ...answer, body: { ...answer.body, retryable: answer.body.retryable ?? false } });
      }
      answer = { statusCode: 200, body: { status: 'success', topic: topic.topic_name, published: params.messages.length } };
    } else {
      if (typeof params.bucketId !== 'string' || typeof params.objectKey !== 'string') return audited(refusal(400, 'INVALID_REQUEST'));
      const bucket = await store.getBucketRecord(ctx.pool, params.bucketId);
      if (!bucket || bucket.tenant_id !== tenantId || bucket.workspace_id !== workspaceId) return audited(refusal(404, 'BUCKET_NOT_FOUND'));
      resourceId = bucket.id;
      const scoped = { ...base, params: { bucketId: params.bucketId, objectKey: encodeURIComponent(params.objectKey) },
        body: { contentBase64: params.body, contentType: params.contentType } };
      answer = await (type === 'storage.put' ? putAuthorizedObject(scoped, bucket) : STORAGE_HANDLERS.storageGetObject(scoped));
      if (answer.statusCode < 400) answer = { statusCode: 200, body: type === 'storage.put'
        ? { status: 'success', objectKey: params.objectKey, etag: null }
        : { status: 'success', objectKey: params.objectKey, body: answer.body.contentBase64, contentType: answer.body.contentType } };
    }
    if (answer.statusCode >= 400) answer.body.retryable ??= type !== 'events.publish' && answer.statusCode >= 500;
    assertPayloadSize(answer.body, 'output');
    return audited(answer);
  } catch (error) {
    console.error('[control-plane] flow resource step failed', { runId, operationId, attemptId, code: error?.code });
    return audited(refusal(error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 502, error.code === 'PAYLOAD_TOO_LARGE' ? error.code : type === 'mongo.query' ? 'MONGO_OUTCOME_UNKNOWN' : 'RESOURCE_STEP_FAILED', error.code !== 'PAYLOAD_TOO_LARGE' && type !== 'events.publish' && (type !== 'mongo.query' || canRepeatMongoQuery(params))));
  }
}
export const flowStoragePut = ctx => resourceStep(ctx, 'storage.put');
export const flowStorageGet = ctx => resourceStep(ctx, 'storage.get');
export const flowEventsPublish = ctx => resourceStep(ctx, 'events.publish');

export const flowMongoQuery = ctx => resourceStep(ctx, 'mongo.query');
