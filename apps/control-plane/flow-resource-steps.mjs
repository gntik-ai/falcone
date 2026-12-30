import { authorizeFlowRun } from './flow-run-authority.mjs';
import * as store from './tenant-store.mjs';
import { STORAGE_HANDLERS, putAuthorizedObject } from './storage-handlers.mjs';
import { publishAuthorizedTopic } from './kafka-handlers.mjs';
function assertPayloadSize(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
}

const refusal = (statusCode, code, retryable = false) => ({ statusCode, body: { code, message: code, retryable } });
function parse(raw) {
  try {
    const body = JSON.parse(raw);
    const { operationId, attemptId, params, ...extra } = body;
    if (Object.keys(extra).length || ![operationId, attemptId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
      || !params || typeof params !== 'object' || Array.isArray(params)) return null;
    return { operationId, attemptId, params };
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
    flowAudit: { ...(flowId ? { flowId } : { rootFlowId: authority.rootFlowId }), runId: authority.actualRunId, ...(authority.actualRunId !== runId ? { rootRunId: runId } : {}), operationId, attemptId, stepType: type, ...(resourceId ? { resourceId } : {}) } });
  try {
    assertPayloadSize({ params }, 'input');
    const identity = { tenantId, workspaceId, workspaceIds: [workspaceId], sub: principal, actorType: 'service_account', roles: ['workspace_service_account'] };
    const base = { ...ctx, identity, rawBody: undefined, rawBodyIsBinary: false, contentType: 'application/json', query: {}, req: { headers: {} } };
    let answer;
    if (type === 'events.publish') {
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
    return audited(refusal(error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 502, error.code === 'PAYLOAD_TOO_LARGE' ? error.code : 'RESOURCE_STEP_FAILED', error.code !== 'PAYLOAD_TOO_LARGE' && type !== 'events.publish'));
  }
}
export const flowStoragePut = ctx => resourceStep(ctx, 'storage.put');
export const flowStorageGet = ctx => resourceStep(ctx, 'storage.get');
export const flowEventsPublish = ctx => resourceStep(ctx, 'events.publish');
