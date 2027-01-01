import { expect, test } from 'vitest'
import { quotaState, quotaPosture, limitUsageStatus, formatDimensionValue } from '../src/pages/shared/quota'
import { normalize } from '../src/pages/consoleQuotas/posture'
import { normalizeMetrics } from '../src/pages/consoleObservability/model'

test.each([
  [2, 3, 'below'], [3, 3, 'at'], [4, 3, 'over'], [null, 3, 'no_data'],
  [0, -1, 'below'], [4, null, 'below'], [0, 0, 'at'], [1, 0, 'over'],
] as const)('compares usage %s with limit %s as %s on every surface', (used, limit, state) => {
  expect(quotaState(used, limit)).toBe(state)
  const row = { dimensionId: 'd', measuredValue: used ?? undefined, hardLimit: limit }
  const quotas = normalize({ dimensions: [row], hardLimitBreaches: ['d'] }, { overallPosture: 'critical', hardLimitDimensions: ['d'] })
  const metrics = normalizeMetrics({ dimensions: [row] }, null)
  expect(quotas.dimensions[0].state).toBe(state)
  expect(metrics.dimensions[0].state).toBe(state)
  expect(quotas.overallPosture).toBe(metrics.overallPosture)
  expect(limitUsageStatus({ currentUsage: used, effectiveValue: limit })).toBe({ below: 'within_limit', at: 'at_limit', over: 'over_limit', no_data: 'unknown' }[state])
})

test('unavailable readings remain missing even when the server supplies zero', () => {
  const row = { dimensionId: 'storage.bytes', measuredValue: 0, hardLimit: 100, freshnessStatus: 'unavailable' as const }
  for (const dimension of [normalize({ dimensions: [row] }, {}).dimensions[0], normalizeMetrics({ dimensions: [row] }, null).dimensions[0]]) {
    expect(dimension.state).toBe('no_data')
    expect(dimension.measuredValue).toBeNull()
    expect(dimension.pctUsed).toBeNull()
  }
  expect(limitUsageStatus({ currentUsage: 0, effectiveValue: 100, usageStatus: 'unknown' })).toBe('unknown')
})

test('missing freshness never claims a fresh reading and byte values share one format', () => {
  expect(normalize({ dimensions: [{ measuredValue: 51 }] }, {}).dimensions[0].freshnessStatus).toBe('unavailable')
  expect(formatDimensionValue(51, { dimensionKey: 'storage.bytes' })).toBe('51 B')
  expect(formatDimensionValue(5368709120, { unit: 'bytes' })).toBe('5.0 GB')
})


test('posture uses measured dimensions when some dimensions have no data', () => {
  expect(quotaPosture([{ state: 'below', isWarning: false }, { state: 'no_data', isWarning: false }])).toBe('healthy')
  expect(quotaPosture([{ state: 'no_data', isWarning: false }])).toBe('unknown')
})

test('a fresh response uses its evaluation time when dimension timestamps are absent', () => {
  const evaluatedAt = '2026-12-29T12:00:00Z'
  expect(normalize({ evaluatedAt, dimensions: [{ dimensionId: 'max_workspaces', measuredValue: 3, hardLimit: 3, freshnessStatus: 'fresh' }] }, {}).dimensions[0].measuredAt).toBe(evaluatedAt)
})
