import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { withPostgresSsl } from '../../packages/internal-contracts/src/transport-security.mjs';
import { request, setting, segment } from './client.mjs';

test('staging control workflow completes with a Temporal locator', async () => {
  let pool;
  try {
    const workspaceId = setting('ALPHA_PROOF_FLOWS_WORKSPACE_ID');
    const flowId = setting('ALPHA_PROOF_REFUSED_FLOW_ID');
    const path = `/v1/flows/workspaces/${segment(workspaceId)}/flows/${segment(flowId)}/executions`;
    const receipt = await request(path, 'POST', {});
    assert.ok(receipt.executionId);
    const deadline = Date.now() + 180000;
    let status;
    do {
      status = await request(`${path}/${segment(receipt.executionId)}`);
      if (['Completed', 'Failed', 'Cancelled', 'Terminated', 'TimedOut'].includes(status.status)) break;
      await delay(1000);
    } while (Date.now() < deadline);
    assert.equal(status.status, 'Completed');
    pool = new pg.Pool(withPostgresSsl({ connectionString: setting('DATABASE_URL') }));
    const locator = (await pool.query('SELECT backend FROM flow_backend_locators WHERE tenant_id=$1 AND workspace_id=$2 AND execution_id=$3',
      [setting('ALPHA_PROOF_TENANT_ID'), workspaceId, receipt.executionId])).rows[0];
    assert.equal(locator?.backend, 'temporal');
  } catch { throw new Error('STAGING_WORKFLOW_SMOKE_FAILED'); }
  finally { if (pool) { try { await pool.end(); } catch { throw new Error('STAGING_WORKFLOW_SMOKE_FAILED'); } } }
});
