import test from 'node:test';
import assert from 'node:assert/strict';

import { OPENAPI_PATH, readJson } from '../../scripts/lib/quality-gates.mjs';
import { readGatewayPolicyValues } from '../../scripts/lib/gateway-policy.mjs';
import { readPublicRouteCatalog } from '../../scripts/lib/public-api.mjs';
import { readTestingStrategy, readReferenceDataset } from '../../scripts/lib/testing-strategy.mjs';

const document = readJson(OPENAPI_PATH);
const values = readGatewayPolicyValues();
const routeCatalog = readPublicRouteCatalog();
const strategy = readTestingStrategy();
const dataset = readReferenceDataset();

test('gateway hardening contract covers QoS, uniform errors, idempotency, and correlation propagation', () => {
  const eventSourcePaths = new Map([
    ['streamCollectionChanges', '/v1/realtime/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/changes'],
    ['streamTableChanges', '/v1/realtime/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/changes']
  ]);
  const eventSourceOperations = [];

  for (const route of routeCatalog.routes) {
    assert.equal(typeof route.gatewayQosProfile, 'string');
    assert.equal(typeof route.gatewayRequestValidationProfile, 'string');
    assert.equal(route.errorEnvelope, 'ErrorResponse');
    // EventSource and the signed public webhook have their own header contracts.
    // Other operations keep the required client correlation header.
    if (eventSourcePaths.has(route.operationId)) {
      assert.equal(route.path, eventSourcePaths.get(route.operationId));
      assert.equal(route.method, 'GET');
      assert.equal(route.family, 'realtime');
      assert.equal(route.gatewayAuthMode, 'query_api_key_sse');
      assert.equal(route.correlationIdRequired, false, route.operationId);
      eventSourceOperations.push(route.operationId);
    } else if (route.operationId === 'deliverFlowWebhook') {
      assert.equal(route.path, '/v1/flow-hooks/{hookId}');
      assert.equal(route.method, 'POST');
      assert.equal(route.family, 'flows');
      assert.equal(route.gatewayAuthMode, 'none');
      assert.equal(route.correlationIdRequired, false);
      assert.equal(route.supportsIdempotencyKey, false);
      assert.equal(route.maxRequestBodyBytes, 262144);
    } else {
      assert.equal(route.correlationIdRequired, true, route.operationId);
      assert.notEqual(route.gatewayAuthMode, 'query_api_key_sse', route.operationId);
    }
    assert.equal(route.correlationIdGeneratedWhenMissing, true, route.operationId);
    assert.equal(route.internalRequestMode, 'validated_attestation');
    assert.ok(route.maxRequestBodyBytes > 0);

    if (route.supportsIdempotencyKey) {
      assert.equal(route.idempotencyReplayHeader, 'X-Idempotency-Replayed');
      assert.equal(route.idempotencyTtlSeconds, 86400);
    }
  }

  assert.deepEqual(eventSourceOperations.sort(), [...eventSourcePaths.keys()].sort());
  assert.equal(values.gatewayPolicy.correlation.generateWhenMissing, true);
  assert.deepEqual(values.gatewayPolicy.errorEnvelope.requiredFields, [
    'status',
    'code',
    'message',
    'detail',
    'requestId',
    'correlationId',
    'timestamp',
    'resource'
  ]);
});

test('openapi exposes gateway resilience responses for public operations', () => {
  for (const [path, pathItem] of Object.entries(document.paths)) {
    if (path === '/health') continue;

    for (const [method, operation] of Object.entries(pathItem)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;

      assert.ok(operation.responses['429'], `${method.toUpperCase()} ${path} missing 429`);
      assert.ok(operation.responses['431'], `${method.toUpperCase()} ${path} missing 431`);
      assert.ok(operation.responses['504'], `${method.toUpperCase()} ${path} missing 504`);

      if (operation.requestBody || ['post', 'put', 'patch', 'delete'].includes(method)) {
        assert.ok(operation.responses['413'], `${method.toUpperCase()} ${path} missing 413`);
      }
    }
  }
});

test('reference testing strategy includes resilience fixtures for invalid headers, oversized bodies, and idempotent retry', () => {
  const scenarioIds = new Set(strategy.cross_domain_matrix.scenarios.map((scenario) => scenario.id));
  const fixtureIds = new Set(dataset.resilience_cases.map((entry) => entry.id));

  for (const scenarioId of ['RS-EVT-002', 'RS-EVT-003', 'RS-SEC-002', 'RS-DAT-002']) {
    assert.equal(scenarioIds.has(scenarioId), true, `missing scenario ${scenarioId}`);
  }

  for (const fixtureId of [
    'resilience-invalid-headers',
    'resilience-oversized-body',
    'resilience-idempotent-retry',
    'resilience-event-gateway-load'
  ]) {
    assert.equal(fixtureIds.has(fixtureId), true, `missing resilience fixture ${fixtureId}`);
  }
});
