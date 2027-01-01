import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDimensionCounts } from '../../packages/provisioning-orchestrator/src/repositories/consumption-repository.mjs';
import { dimensionsFromLimits } from '../../apps/control-plane/metrics-handlers.mjs';

test('real consumption resolver keeps dimensions without sources unavailable through metrics normalization', async () => {
  const limits = ['max_storage_bytes', 'max_workspace_members', 'max_workspaces'].map((dimensionKey) => ({ dimensionKey, effectiveValue: 3 }));
  const counts = await resolveDimensionCounts({ catalogDimensions: [], workspaces: [{ tenantId: 'tenant-a' }] }, 'tenant-a', limits);
  const measuredAt = '2026-12-29T12:00:00Z';
  const { dimensions } = dimensionsFromLimits(limits.map((limit) => ({ ...limit, ...counts.get(limit.dimensionKey) })), measuredAt);
  for (const dimension of dimensions.slice(0, 2)) {
    assert.deepEqual(counts.get(dimension.dimensionId), { currentUsage: null, usageStatus: 'unknown', usageUnknownReason: 'NO_QUERY_MAPPING' });
    assert.equal(dimension.measuredValue, null);
    assert.equal(dimension.freshnessStatus, 'unavailable');
    assert.equal(dimension.measuredAt, null);
    assert.equal(dimension.remainingToHardLimit, null);
  }
  assert.equal(dimensions[2].measuredValue, 1);
  assert.equal(dimensions[2].freshnessStatus, 'fresh');
  assert.equal(dimensions[2].measuredAt, measuredAt);
});
