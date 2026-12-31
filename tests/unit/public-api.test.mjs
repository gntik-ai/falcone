import test from 'node:test';
import assert from 'node:assert/strict';

import { OPENAPI_PATH, readJson } from '../../scripts/lib/quality-gates.mjs';
import {
  buildRouteCatalog,
  collectPublicApiViolations,
  listFamilyDocumentPaths,
  readGatewayRouting,
  readPublicApiTaxonomy,
  readPublicRouteCatalog
} from '../../scripts/lib/public-api.mjs';

test('#1090: both catalogs publish the same workspace bucket list bindings, capability and audiences', () => {
  const path = '/v1/storage/workspaces/{workspaceId}/buckets';
  const catalog = readPublicRouteCatalog();
  const entry = catalog.routes.find((r) => r.path === path && r.method === 'GET');
  assert.ok(entry);
  assert.equal(entry.operationId, 'listWorkspaceStorageBuckets');
  assert.equal(entry.tenantBinding, 'required');
  assert.equal(entry.workspaceBinding, 'required');
  assert.deepEqual(entry.planCapabilityAnyOf, ['data.storage.bucket']);
  assert.equal(entry.rateLimitClass, 'data-read');
  assert.deepEqual(entry.audiences, ['developer_external', 'workspace_owner', 'workspace_admin',
    'workspace_developer', 'workspace_viewer', 'workspace_service_account', 'platform_team']);
  const gatewayEntry = readJson('deploy/gateway-config/public-route-catalog.json').find((r) => r.path === path && r.method === 'GET');
  assert.deepEqual(gatewayEntry, entry);
});

test('public API taxonomy, gateway routing, and generated route catalog remain aligned', () => {
  const document = readJson(OPENAPI_PATH);
  const taxonomy = readPublicApiTaxonomy();
  const routeCatalog = readPublicRouteCatalog();
  const regeneratedCatalog = buildRouteCatalog(document, taxonomy);
  const violations = collectPublicApiViolations({
    document,
    taxonomy,
    routeCatalog,
    gatewayRouting: readGatewayRouting()
  });

  assert.equal(taxonomy.release.path_version, 'v1');
  assert.equal(taxonomy.release.header_version, '2026-03-26');
  assert.equal(taxonomy.release.openapi_semver, '1.23.0');
  assert.equal(listFamilyDocumentPaths().length, taxonomy.families.length);
  assert.deepEqual(routeCatalog.routes, regeneratedCatalog.routes);
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics/{resourceId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics/{resourceId}/access'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/workspaces/{workspaceId}/inventory'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics/{resourceId}/publish'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics/{resourceId}/stream'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/topics/{resourceId}/metadata'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/workspaces/{workspaceId}/bridges'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/events/workspaces/{workspaceId}/bridges/{bridgeId}'));
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/actions/{resourceId}/kafka-triggers'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/actions/{resourceId}/kafka-triggers/{triggerId}'), false);
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/metrics/workspaces/{workspaceId}/gateway-streams'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/metrics/workspaces/{workspaceId}/kafka-topics'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/metrics/workspaces/{workspaceId}/event-dashboards'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/iam/realms/{realmId}/users/{iamUserId}/credential-resets'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/auth/login-sessions'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/auth/signups'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/auth/password-recovery-requests'));
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/packages'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/packages/{packageName}'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/triggers'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/triggers/{triggerName}'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/rules'), false);
  assert.equal(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/rules/{ruleName}'), false);
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/functions/workspaces/{workspaceId}/inventory'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/roles'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/users/{postgresUserName}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/databases/{databaseName}/schemas/{schemaName}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/security'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/databases/{databaseName}/schemas/{schemaName}/tables/{tableName}/policies'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/grants'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/databases/{databaseName}/extensions'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/templates'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/inventory'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/rows/by-primary-key'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/bulk/insert'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/schemas/{schemaName}/tables/{tableName}/imports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/credentials'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/saved-queries/{savedQueryId}/execute'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/postgres/workspaces/{workspaceId}/data/{databaseName}/published/{endpointSlug}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/documents/{documentId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/bulk/write'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/aggregations'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/imports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/exports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/transactions'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/mongo/workspaces/{workspaceId}/data/{databaseName}/collections/{collectionName}/change-streams'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/invitations/{invitationId}/acceptance'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/ownership-transfers'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/permission-recalculations/{permissionRecalculationId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/permission-recalculations/{permissionRecalculationId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/service-accounts/{serviceAccountId}/credential-rotations'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/storage/workspaces/{workspaceId}/credentials'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/storage/workspaces/{workspaceId}/credentials/{credentialId}/rotations'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/exports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/imports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/storage/workspaces/{workspaceId}/buckets/{bucketId}/exports/{manifestId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/clone'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/api-surface'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/applications/templates'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/workspaces/{workspaceId}/applications/{applicationId}/federation/providers/{providerId}'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/dashboard'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/inventory'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/exports'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/reactivation'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/purge'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/tenants/{tenantId}/iam-access'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/iam/tenants/{tenantId}/activity'));
  assert.ok(routeCatalog.routes.some((route) => route.path === '/v1/iam/workspaces/{workspaceId}/activity'));
  assert.ok(routeCatalog.routes.every((route) => typeof route.gatewayQosProfile === 'string'));
  assert.ok(routeCatalog.routes.every((route) => typeof route.gatewayRequestValidationProfile === 'string'));
  assert.ok(routeCatalog.routes.every((route) => route.errorEnvelope === 'ErrorResponse'));
  assert.deepEqual(violations, []);
  assert.ok(taxonomy.resource_taxonomy.some((entry) => entry.resource_type === 'storage_export_manifest'));
  assert.ok(taxonomy.resource_taxonomy.some((entry) => entry.resource_type === 'storage_import_result'));
});

test('Only the exact public Flow delivery operation uses stored scope and signature headers', () => {
  const catalog = buildRouteCatalog();
  const delivery = catalog.routes.find(route => route.operationId === 'deliverFlowWebhook');
  assert.equal(delivery.authRequired, false);
  assert.equal(delivery.gatewayAuthMode, 'none');
  assert.equal(delivery.tenantBinding, 'stored_hook');
  assert.equal(delivery.workspaceBinding, 'stored_hook');
  assert.equal(delivery.maxRequestBodyBytes, 262144);
  assert.equal(delivery.correlationIdRequired, false);
  assert.deepEqual(delivery.gatewayContextHeaders, []);
  assert.deepEqual(delivery.planCapabilityAnyOf, []);
  for (const route of catalog.routes.filter(route => route.family === 'flows' && route !== delivery)) {
    assert.equal(route.authRequired, true, route.operationId);
    assert.equal(route.gatewayAuthMode, 'bearer_oidc', route.operationId);
  }
});

test('Flow route actions distinguish reading, running and named approval signals', () => {
  const routes = readPublicRouteCatalog().routes;
  for (const operationId of ['listFlows', 'getFlow', 'listFlowExecutions', 'getFlowExecution', 'listFlowTaskTypes', 'getFlowSchedule', 'listFlowWebhooks']) {
    const route = routes.find(route => route.operationId === operationId);
    assert.equal(route.requiredAction, 'flow.read', operationId);
    assert.ok(route.audiences.includes('tenant_viewer'), operationId);
    assert.ok(route.audiences.includes('workspace_viewer'), operationId);
  }
  for (const operationId of ['cancelFlowExecution', 'retryFlowExecution', 'pauseFlowSchedule', 'resumeFlowSchedule', 'triggerFlowSchedule', 'pauseFlowWebhook', 'resumeFlowWebhook', 'rotateFlowWebhookSecret']) {
    const route = routes.find(route => route.operationId === operationId);
    assert.equal(route.requiredAction, 'flow.run', operationId);
    assert.ok(route.audiences.includes('workspace_developer'), operationId);
    for (const role of ['tenant_developer', 'tenant_viewer', 'workspace_viewer']) assert.ok(!route.audiences.includes(role), `${operationId}: ${role}`);
  }
  assert.ok(routes.find(route => route.operationId === 'signalFlowExecution').audiences.includes('workspace_viewer'));
});
