import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

import { forwardMigration } from '../../apps/control-plane/governance-schema.mjs';
import { main as queryOperation } from '../../packages/provisioning-orchestrator/src/actions/async-operation-query.mjs';

test('Result returns completed and failed outcomes from the real async-operation migrations', { timeout: 30000 }, async () => {
  // Keep the integration test on the sandbox's local PostgreSQL only.
  const client = new pg.Client({
    host: '127.0.0.1',
    port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE,
    connectionTimeoutMillis: 5000
  });
  const schema = `result_regression_${randomUUID().replaceAll('-', '')}`;
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    const migrations = new URL('../../packages/provisioning-orchestrator/src/migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = forwardMigration(await readFile(new URL(name, migrations), 'utf8'));
      if (/\basync_operations\b/.test(sql)) {
        await client.query(sql);
      }
    }

    const finishedAt = new Date('2026-12-29T12:00:00Z');
    const operations = [];
    for (const status of ['completed', 'failed']) {
      const operationId = randomUUID();
      operations.push({ operationId, status });
      await client.query(`
        INSERT INTO async_operations
          (operation_id, tenant_id, actor_id, actor_type, operation_type, status,
           correlation_id, error_summary, updated_at)
        VALUES ($1, 'result-tenant', 'result-admin', 'tenant_admin', 'workspace.create', $2,
                'result-correlation', $3, $4)
      `, [operationId, status, status === 'failed' ? { message: 'Provisioning failed', retryable: false } : null, finishedAt]);
    }

    for (const actorType of ['tenant_admin', 'superadmin']) {
      for (const { operationId, status } of operations) {
        const request = queryType => queryOperation({
          __ow_headers: {
            'x-auth-subject': 'result-admin',
            'x-actor-type': actorType,
            ...(actorType === 'tenant_admin' ? { 'x-tenant-id': 'result-tenant' } : {})
          },
          queryType,
          operationId
        }, { db: client, log() {} });

        assert.equal((await request('detail')).statusCode, 200);
        assert.equal((await request('logs')).statusCode, 200);
        let response;
        await assert.doesNotReject(async () => {
          response = await request('result');
        }, `Result must load for an existing ${status} operation as ${actorType}, using migrated columns`);
        assert.equal(response.statusCode, 200);
        assert.equal(response.body.status, status);
        assert.equal(response.body.resultType, status === 'completed' ? 'success' : 'failure');
        assert.equal(new Date(response.body.completedAt).toISOString(), finishedAt.toISOString());
        if (status === 'failed') {
          assert.equal(response.body.failureReason, 'Provisioning failed');
          assert.equal(response.body.retryable, false);
        }
      }
    }
  } finally {
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await client.end();
    }
  }
});
