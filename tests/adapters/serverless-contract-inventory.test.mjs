import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateInventory } from '../../scripts/validate-contract-inventory.mjs';

test('inventory consumer preflight permits MCP inventory work and names remaining migration and WebSocket blockers', () => {
  const inventory = JSON.parse(readFileSync(new URL('../../docs/serverless/contract-inventory.json', import.meta.url)));
  const report = validateInventory(inventory);
  assert.deepEqual(Object.entries(report.consumers).filter(([, value]) => value.can_resume).map(([id]) => id), ['#1326']);
  const deployedMcp = inventory.contracts.filter(record => record.protocol === 'mcp' && record.status === 'observed');
  assert.deepEqual(deployedMcp, []);
  assert.ok(inventory.contracts.some(record => record.protocol === 'mcp' && record.status === 'source-defined'));
  assert.equal(report.consumers['#1338'].blockers.length, 16);
  for (const id of ['#1328', '#1338', '#1366']) {
    assert.ok(report.consumers[id].blockers.every(reason => typeof reason === 'string' && reason.length > 0));
  }
});
