import http from 'node:http';
import { createFlowMonitoringExecutor } from '../../apps/control-plane-executor/src/runtime/flow-monitoring-executor.mjs';
import { generateKeyPairSync, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import { createControlPlaneServer } from '../../apps/control-plane-executor/src/runtime/server.mjs';
import { createFlowExecutor, createFlowStore } from '../../apps/control-plane-executor/src/runtime/flow-executor.mjs';
import { createNativeRunStore, createBackendLocator, createNativeWorkflowBackend, createWorkflowBackend } from '../../apps/control-plane-executor/src/runtime/workflow-backend.mjs';

export const identity = { tenantId: 'tenant-a', workspaceId: 'workspace-a', workspaceIds: ['workspace-a'], actorId: 'actor-a', roles: ['workspace_admin'] };
export const flowId = 'order';
export const runId = 'c9693c60-9cc3-4ad0-87db-415f952665df';
const listen = async (server, port = 0) => { await new Promise(resolve => server.listen(port, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; };
export async function harness(t, { nativeAlpha = true, temporalClient, cohort = () => true, proxy = false, idempotencyPool, pool, temporalAvailable = true, quotaGate, auditSink, definition, readApprovalRoles, apiKeyStore, fetchImpl, verifiedIdentities = { verified: identity } } = {}) {
  const calls = [];
  let response = { status: 201, body: { runId, acceptance: 'accepted' } };
  const keys = generateKeyPairSync('ed25519');
  const engine = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const token = req.headers.authorization?.slice(7);
    const parts = token.split('.');
    assert.equal(verify(null, Buffer.from(parts.slice(0, 2).join('.')), keys.publicKey, Buffer.from(parts[2], 'base64url')), true);
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    calls.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : undefined, claims, headers: req.headers });
    const reply = typeof response === 'function' ? await response(calls.at(-1))
      : new URL(req.url, 'http://engine').pathname.endsWith('/nodes') ? { status: 200, body: { runId, nodes: [] } }
      : req.url.includes('/events?') ? { status: 200, body: { events: [], nextAfter: 0, terminal: true } } : response;
    const text = JSON.stringify(reply.body);
    if (reply.cut) {
      // The effect is already recorded by the handler: lose the second half of the answer.
      res.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.write(text.slice(0, text.length >> 1), () => res.socket.destroy());
      return;
    }
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(text);
  });
  const baseUrl = await listen(engine);
  t.after(() => new Promise(resolve => { engine.closeAllConnections(); engine.close(resolve); }));
  const runStore = pool ? createNativeRunStore(pool) : new Map();
  await runStore.ensureSchema?.();
  runStore.functionCalls = async () => [];
  const locator = createBackendLocator(pool);
  await locator.ensureSchema();
  const native = createNativeWorkflowBackend({ runStore, baseUrl, issuer: 'facade', audience: 'engine', caller: 'falcone', keyId: 'alpha', privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), fetchImpl, plans: [{ ...identity, flowId, version: 1, compiledPlanHash: `sha256:${'a'.repeat(64)}` }] });
  const workflowBackend = createWorkflowBackend({ nativeAlpha, temporalAvailable, native, cohort, locator });
  const store = createFlowStore({ pool });
  await store.ensureSchema();
  await store.insertVersion({ ...identity, flowId, definition: definition ?? { apiVersion: 'v1.0', nodes: [{ id: 'invoke', type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: {} } }] } });
  const executor = createFlowExecutor({ store, temporalClient, quotaGate, auditSink, readApprovalRoles, logger: { error() {} } });
  const server = createControlPlaneServer({ apiKeyStore, idempotencyPool, registry: {}, controlPlaneUpstream: proxy ? baseUrl : undefined, flowExecutor: executor, workflowBackend, flowMonitoringExecutor: createFlowMonitoringExecutor({ workflowBackend }), gatewaySharedSecret: 'required', jwtVerifier: { verify: async token => verifiedIdentities[token] ? { ...verifiedIdentities[token] } : undefined }, logger: { error() {} } });
  const publicUrl = await listen(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await executor.close(); });
  const route = `/v1/flows/workspaces/${identity.workspaceId}/flows/${flowId}/executions`;
  return {
    calls, executor, workflowBackend, native, store, locator, runStore, publicUrl,
    // Stop listening (new connections are refused) and later listen again on the same port.
    async closeEngine() { await new Promise(resolve => { engine.close(resolve); engine.closeAllConnections(); }); },
    async reopenEngine() { await listen(engine, Number(new URL(baseUrl).port)); },
    engineListening: () => engine.listening,
    respond(handler) { response = handler; },
    reply(status, body) { response = { status, body }; },
    async request(method = 'POST', suffix = '', body = {}, headers = {}, path) {
      const res = await fetch(publicUrl + (path ?? route + suffix), { method, headers: { authorization: 'Bearer verified', 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() };
    }
  };
}
