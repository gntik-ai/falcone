import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { ApiError, JsonValue } from '@in-falcone/console-api/http'
import type { FlowDefinition, TaskTypeDescriptor } from './flows'

const enc = encodeURIComponent

const flowsBase = (workspaceId: string) => `/v1/flows/workspaces/${enc(workspaceId)}/flows`

export interface FlowSummary {
  hasUnpublishedChanges?: boolean
  publishedVersion?: number | null
  flowId: string
  name: string
  status?: string
  dslApiVersion?: string
  createdAt?: string
  updatedAt?: string
  createdBy?: string
}

export interface FlowDefinitionRecord {
  nativeFlow?: boolean
  hasUnpublishedChanges?: boolean
  publishedVersion?: number | null
  flowId: string
  name: string
  status?: string
  dslApiVersion?: string
  definition?: FlowDefinition
  definitionYaml?: string | null
  createdAt?: string
  updatedAt?: string
}

export interface FlowPublishResult {
  triggers?: { publicWebhooks?: import('../flowStarts/api').PublishedHook[]; webhooks?: import('../flowStarts/api').PublishedHook[] }
  flowId: string
  version: number
  createdAt?: string
}

// A validation error entry carried by a draft or publish rejection.
export interface FlowServerError {
  code: string
  path?: string
  nodeId?: string | null
  message: string
  params?: Record<string, unknown>
}

// Normalised rejection a caller can map onto canvas nodes. `body.errors` mirrors the spec
// requirement ("the rejected Promise SHALL carry an error object whose body.errors array
// includes entries with nodeId fields").
export interface FlowApiError {
  status: number
  code: string
  message: string
  body: { errors: FlowServerError[] }
}

export function isFlowApiError(value: unknown): value is FlowApiError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'body' in value &&
    typeof (value as { body?: unknown }).body === 'object' &&
    (value as { body: { errors?: unknown } }).body !== null &&
    Array.isArray((value as { body: { errors?: unknown } }).body.errors)
  )
}

// Re-shape a raw ApiError into a FlowApiError, lifting the preserved top-level `errors` array
// (see http.ts DV3) into `body.errors`. The caller displays these entries for 400 and 422.
function toFlowApiError(rawError: unknown): FlowApiError {
  const error = (rawError ?? {}) as Partial<ApiError> & { errors?: unknown }
  const rawErrors: unknown[] = Array.isArray(error.errors) ? (error.errors as unknown[]) : ['INVALID_EVENT_TOPIC', 'INVALID_EVENT_FILTER'].includes(error.code ?? '') ? [{ code: error.code, message: error.message }] : []
  const errors: FlowServerError[] = rawErrors
    .filter(
      (entry): entry is { [key: string]: unknown } =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    )
    .map((entry) => ({
      code: typeof entry.code === 'string' ? entry.code : 'FLW-EUNKNOWN',
      ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
      nodeId: typeof entry.nodeId === 'string' ? entry.nodeId : null,
      message: typeof entry.message === 'string' ? entry.message : 'Validation error',
      ...(typeof entry.params === 'object' && entry.params !== null && !Array.isArray(entry.params)
        ? { params: entry.params as Record<string, unknown> }
        : {})
    }))
  return {
    status: typeof error.status === 'number' ? error.status : 0,
    code: typeof error.code === 'string' ? error.code : 'FLOW_API_ERROR',
    message: typeof error.message === 'string' ? error.message : 'Flow API request failed',
    body: { errors }
  }
}

export function getFlow(workspaceId: string, flowId: string): Promise<FlowDefinitionRecord> {
  return requestConsoleSessionJson<FlowDefinitionRecord>(`${flowsBase(workspaceId)}/${enc(flowId)}`)
}

export function deleteFlow(workspaceId: string, flowId: string) {
  return requestConsoleSessionJson(`${flowsBase(workspaceId)}/${enc(flowId)}`, { method: 'DELETE' })
}

export async function updateFlowDraft(
  workspaceId: string,
  flowId: string,
  input: { name?: string; definition: FlowDefinition; definitionYaml?: string }
): Promise<FlowDefinitionRecord> {
  try {
    return await requestConsoleSessionJson<FlowDefinitionRecord>(`${flowsBase(workspaceId)}/${enc(flowId)}`, {
      method: 'PATCH',
      body: { name: input.name, definition: input.definition, ...(input.definitionYaml === undefined ? {} : { definition_yaml: input.definitionYaml }) } as unknown as JsonValue
    })
  } catch (error) {
    throw toFlowApiError(error)
  }
}

export async function publishFlow(
  workspaceId: string,
  flowId: string
): Promise<FlowPublishResult> {
  try {
    return await requestConsoleSessionJson<FlowPublishResult>(
      `${flowsBase(workspaceId)}/${enc(flowId)}/versions`,
      { method: 'POST' }
    )
  } catch (rawError) {
    throw toFlowApiError(rawError)
  }
}


export { startFlowExecution } from '../flowExecution'
export async function listTaskTypes(workspaceId: string): Promise<TaskTypeDescriptor[]> {
  const response = await requestConsoleSessionJson<{ items: TaskTypeDescriptor[] }>(`/v1/flows/workspaces/${enc(workspaceId)}/task-types`)
  return response.items ?? []
}
