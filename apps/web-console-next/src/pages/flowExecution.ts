import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { ApiError } from '@in-falcone/console-api/http'

export interface FlowExecutionAck { executionId: string }

export function startFlowExecution(workspaceId: string, flowId: string) {
  return requestConsoleSessionJson<FlowExecutionAck>(`/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows/${encodeURIComponent(flowId)}/executions`, {
    method: 'POST', body: {}, suppressUnauthorizedInvalidation: true
  })
}

export function executionPath(flowId: string, executionId: string) {
  return `/console/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(executionId)}`
}

export function executionError(cause: unknown): { key: string; step?: string } | null {
  const error = (cause ?? {}) as Partial<ApiError>
  if (error.status === 503) return { key: 'engineUnavailable' }
  if (error.status === 422 && error.code === 'NATIVE_DEFINITION_REJECTED') {
    // Display only the unsupported step identifier, never the response body.
    const step = /^Unsupported (?:node|step):[ \t]*([^\r\n]{1,256})$/i.exec(error.reason ?? error.message ?? '')?.[1].trim()
    return step ? { key: 'unsupportedStep', step } : { key: 'nativeRejected' }
  }
  return null
}
