import { requestConsoleSessionJson } from '@in-falcone/console-api/session'

export interface FlowSummary {
  publishedTriggerKinds?: string[]
  hasUnpublishedChanges?: boolean
  publishedVersion?: number | null
  flowId: string; name: string; status?: string; dslApiVersion?: string
  createdAt?: string; updatedAt?: string; createdBy?: string
}
export const flowsPath = (workspaceId: string) => `/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows`
// A repeated domain-route 401 belongs to the page; refresh failure still invalidates the session.
export function listFlows(workspaceId: string) {
  return requestConsoleSessionJson<{ items: FlowSummary[] }>(flowsPath(workspaceId), { method: 'GET' })
}
export function createFlowDraft(workspaceId: string, name: string) {
  return requestConsoleSessionJson<FlowSummary>(flowsPath(workspaceId), { method: 'POST', body: { name } })
}
export function deleteFlow(workspaceId: string, flowId: string) {
  return requestConsoleSessionJson(`${flowsPath(workspaceId)}/${encodeURIComponent(flowId)}`, { method: 'DELETE' })
}
export { startFlowExecution } from '../flowExecution'
// The designer remains in the legacy document until its own migration lands.
export const designerNavigation = { assign: (href: string) => window.location.assign(href) }
