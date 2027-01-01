export type QuotaState = 'below' | 'at' | 'over' | 'no_data'

export function quotaState(usage: number | null | undefined, limit: number | null | undefined, freshness?: string): QuotaState {
  if (freshness === 'unavailable' || usage == null || !Number.isFinite(usage)) return 'no_data'
  if (limit == null || limit < 0) return 'below'
  return usage > limit ? 'over' : usage === limit ? 'at' : 'below'
}

export function quotaPercent(usage: number | null, limit: number | null) {
  return usage !== null && limit !== null && limit >= 0 ? limit === 0 ? usage > 0 ? 100 : 0 : Math.round(usage / limit * 100) : null
}

export function quotaPosture(rows: { state: QuotaState; isWarning: boolean }[]) {
  return rows.some((row) => row.state === 'over') ? 'critical'
    : rows.some((row) => row.state === 'at' || row.isWarning) ? 'warning'
    : !rows.some((row) => row.state !== 'no_data') ? 'unknown' : 'healthy'
}

export function limitUsageStatus(row: { currentUsage?: number | null; effectiveValue?: number | null; usageStatus?: string }) {
  const state = quotaState(row.currentUsage, row.effectiveValue, row.usageStatus === 'unknown' ? 'unavailable' : undefined)
  if (state === 'no_data') return 'unknown'
  if (state === 'at') return 'at_limit'
  if (state === 'over') return 'over_limit'
  return (quotaPercent(row.currentUsage ?? null, row.effectiveValue ?? null) ?? 0) >= 80 ? 'approaching_limit' : 'within_limit'
}

export function formatBytes(value: number) {
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let size = value, index = 0
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index++ }
  return `${index ? size.toFixed(size >= 10 ? 0 : 1) : size} ${units[index]}`
}
export function formatDimensionValue(value: number, row: { unit?: string | null; dimensionId?: string; dimensionKey?: string }) {
  return row.unit === 'bytes' || (!row.unit && /(?:^|[._])bytes$/i.test(row.dimensionId ?? row.dimensionKey ?? '')) ? formatBytes(value) : String(value)
}

export function quotaMeterThresholds(state: QuotaState) {
  return { warning: 80, destructive: state === 'over' ? 100 : 101 }
}
