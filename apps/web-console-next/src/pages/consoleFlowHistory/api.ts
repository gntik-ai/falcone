import { requestConsoleSessionJson } from '@in-falcone/console-api/session'

export interface ExecutionSummary {
  executionId: string
  workflowId: string
  runId?: string | null
  status?: string | null
  startedAt?: string | null
  closedAt?: string | null
  version?: string | number | null
  startedActor?: string | null
  triggerType?: string | null
  flowId?: string | null
}
export interface ExecutionPage { items: ExecutionSummary[]; nextPageToken?: string | null }
export interface ExecutionFilters {
  flowVersion: string; status: string; triggerType: string; startedAfter: string; startedBefore: string
}
export const emptyFilters: ExecutionFilters = { flowVersion: '', status: '', triggerType: '', startedAfter: '', startedBefore: '' }

// Addresses carry instants so sharing a link across time zones keeps the same range.
export function historyDateInput(value: string) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

// Send typed filters and normalize local or shared dates to RFC 3339.
export function executionsPath(workspaceId: string, flowId: string, filters: ExecutionFilters, pageToken?: string, backend?: 'native' | 'temporal') {
  const search = new URLSearchParams()
  if (filters.status) search.set('status', filters.status)
  if (filters.flowVersion) search.set('version', filters.flowVersion)
  if (filters.triggerType) search.set('startedBy', ({ cron: 'schedule', platform_event: 'event' } as Record<string, string>)[filters.triggerType] ?? filters.triggerType)
  if (backend) search.set('backend', backend)
  for (const name of ['startedAfter', 'startedBefore'] as const) {
    if (filters[name] && Number.isFinite(Date.parse(filters[name]))) search.set(name, new Date(filters[name]).toISOString())
  }
  if (pageToken) search.set('page[after]', pageToken)
  const qs = search.toString()
  return `/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows/${encodeURIComponent(flowId)}/executions${qs ? `?${qs}` : ''}`
}
export function listExecutions(workspaceId: string, flowId: string, filters: ExecutionFilters, pageToken?: string, backend?: 'native' | 'temporal') {
  return requestConsoleSessionJson<ExecutionPage>(executionsPath(workspaceId, flowId, filters, pageToken, backend), {
    method: 'GET',
  })
}
