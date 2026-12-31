import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { ApiError, JsonValue } from '@in-falcone/console-api/http'
import type { ValidationError } from './consoleFlowDesigner/flows'
import { describeFlowValidationError } from './consoleFlowDesigner/validation-errors'

export interface FlowExecutionAck { executionId: string }

export function startFlowExecution(workspaceId: string, flowId: string, input?: Record<string, JsonValue>, version?: number | string) {
  return requestConsoleSessionJson<FlowExecutionAck>(`/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows/${encodeURIComponent(flowId)}/executions`, {
    method: 'POST', body: { ...(input === undefined ? {} : { input }), ...(version == null ? {} : { version: Number(version) }) }
  })
}

export function executionPath(flowId: string, executionId: string) {
  return `/console/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(executionId)}`
}

// `text` is the step and reason of a refusal that gives them; otherwise the page translates `key`.
export function executionError(cause: unknown, locale: string): { key: string; step?: string; text?: string } | null {
  const error = (cause ?? {}) as Partial<ApiError>
  if (error.status === 503) return { key: 'engineUnavailable' }
  if (error.status === 422 && error.code === 'NATIVE_DEFINITION_REJECTED') {
    const [refusal] = (Array.isArray(error.errors) ? error.errors : []) as unknown as ValidationError[]
    if (typeof refusal?.params?.reason === 'string') return { key: 'nativeRejected', text: describeFlowValidationError(refusal, locale) }
    // Without a reason, display only the unsupported step identifier, never the response body.
    const step = /^Unsupported (?:node|step):[ \t]*([^\r\n]{1,256})$/i.exec(error.reason ?? error.message ?? '')?.[1].trim()
    return step ? { key: 'unsupportedStep', step } : { key: 'nativeRejected' }
  }
  return null
}
