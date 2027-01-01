import { quotaState, quotaPercent, quotaPosture, type QuotaState } from '../shared/quota'
export { formatDimensionValue as formatValue } from '../shared/quota'
import type { QuotaDimension, QuotaOverviewResponse, QuotaPostureResponse } from '@in-falcone/console-api/clients'

export interface Dimension extends Omit<QuotaDimension, 'measuredValue' | 'measuredAt'> {
  dimensionId: string
  displayName: string
  hardLimit: number | null
  measuredValue: number | null
  state: QuotaState
  measuredAt: string | null
  pctUsed: number | null
  policyMode: 'enforced' | 'unbounded' | 'not_enforced'
  freshnessStatus: 'fresh' | 'degraded' | 'unavailable'
  isWarning: boolean
  isExceeded: boolean
}
export function normalize(posture: QuotaPostureResponse, overview: QuotaOverviewResponse) {
  const dimensions = (posture.dimensions ?? []).map((row): Dimension => {
    const hardLimit = typeof row.hardLimit === 'number' && row.hardLimit >= 0 ? row.hardLimit : null
    const state = quotaState(row.measuredValue, hardLimit, row.freshnessStatus)
    const measuredValue = state === 'no_data' ? null : row.measuredValue ?? null
    const pctUsed = quotaPercent(measuredValue, hardLimit)
    const isExceeded = state === 'over'
    return { ...row, dimensionId: row.dimensionId ?? '', displayName: row.displayName ?? row.dimensionId ?? '',
      hardLimit, measuredValue, pctUsed, state, isExceeded, isWarning: !isExceeded && (state === 'at' || (pctUsed ?? 0) >= 80),
      measuredAt: measuredValue === null ? null : row.measuredAt ?? posture.evaluatedAt ?? overview.generatedAt ?? null,
      policyMode: row.policyMode ?? 'enforced', freshnessStatus: measuredValue === null ? 'unavailable' : row.freshnessStatus ?? 'unavailable' }
  })
  return { evaluatedAt: posture.evaluatedAt ?? overview.generatedAt ?? null, overallPosture: quotaPosture(dimensions), dimensions }
}
export type Posture = ReturnType<typeof normalize>