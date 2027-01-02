// Functions administration client. Methods, paths, query strings and bodies mirror the legacy page
// legacy base 69296937330b61be2bbf2c7267520196499fc038:src/pages/ConsoleFunctionsPage.tsx and services/functionsApi.ts field for field.
// Every request goes through the shared session client, which owns the single 401 refresh and replay.
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { ApiError, JsonValue } from '@in-falcone/console-api/http'

const enc = encodeURIComponent

export interface FunctionExecutionLimits { timeoutMs?: number; memoryMb?: number; logSizeKb?: number; concurrentInvocations?: number }
export interface FunctionExecution {
  allowedHosts?: string[]
  entrypoint?: string
  runtime?: string
  environment?: Record<string, string>
  limits?: FunctionExecutionLimits
  parameters?: Record<string, unknown>
  secretRefs?: string[]
}
export interface FunctionSource { kind?: string; inlineCode?: string; artifactRef?: string; imageRef?: string; entryFile?: string; digest?: string }
export interface ActivationPolicy { mode?: string; retentionDays?: number; logsRetained?: boolean; resultRetained?: boolean }
export interface FunctionActivation {
  revisionId?: string
  outcome?: string
  caller?: { kind: string; id?: string | null; flowId?: string; runId?: string; operationId?: string; attemptId?: string }
  error?: { kind: string; type?: string; message?: string; line?: number; worker?: { detail?: { reason?: string } } } | null
  activationId: string
  resourceId: string
  status: string
  startedAt: string
  finishedAt?: string
  durationMs: number
  triggerKind: string
  statusCode?: number
  memoryMb?: number
  invocationId?: string
  policy?: ActivationPolicy
}
export interface FunctionAction {
  nativeEngine?: boolean
  resourceId: string
  tenantId?: string
  workspaceId?: string
  actionName: string
  packageName?: string
  namespaceName?: string
  subjectRef?: string
  status?: string
  activeVersionId?: string | null
  servingRevisionId?: string | null
  latestBuild?: FunctionBuild | null
  preparingVersionNumber?: number | null
  activeVersionNumber?: number | null
  rollbackAvailable?: boolean
  versionCount?: number
  unresolvedSecretRefs?: number
  deploymentDigest?: string
  execution: FunctionExecution
  activationPolicy?: ActivationPolicy
  source: FunctionSource
  provisioning?: { state?: string; runtimeMode?: 'wasm' | 'oci'; failureReason?: string; failureClass?: string; gatingMode?: string }
  runtimeDependency?: { state?: string; mode?: string; ready?: boolean; reason?: string }
  httpExposure?: { enabled?: boolean; publicUrl?: string; authPolicy?: string; status?: string }
  kafkaTriggers?: { triggerId?: string; topicRef?: string; status?: string; deliveryMode?: string }[]
  cronTriggers?: { triggerId?: string; schedule?: string; timezone?: string; status?: string; overlapPolicy?: string }[]
  storageTriggers?: { triggerId?: string; bucketRef?: string; eventTypes?: string[]; status?: string }[]
  secretReferences?: { secretName: string; mountAlias?: string; injectionMode?: string }[]
  latestActivation?: FunctionActivation
  timestamps?: { createdAt?: string; updatedAt?: string }
}
export interface SourceLanguage { runtimeIds: string[]; language: string; entryPoint: string; fixedEntryPoint?: boolean; plainSettings: boolean; starterExample: string }
export interface FunctionInventory {
  canBuildFromSource?: boolean
  sourceLanguages?: SourceLanguage[]
  workspaceId: string
  actions: FunctionAction[]
  counts?: { actions?: number; packages?: number; rules?: number; triggers?: number; httpExposures?: number }
  quotaStatus?: { limit?: number; used?: number; remaining?: number; enforcementMode?: string }
}
export interface FunctionVersion {
  versionId: string
  resourceId: string
  versionNumber?: number
  status?: string
  originType?: string
  rollbackEligible?: boolean
  deploymentDigest?: string
  execution?: FunctionExecution
  source?: FunctionSource
  activationPolicy?: ActivationPolicy
  timestamps?: { createdAt?: string; updatedAt?: string }
}
export interface VersionCollection { items: FunctionVersion[]; page?: { size?: number; nextCursor?: string } }
// A background call (responseMode "accepted") is not over while it has one of these states.
export const isOpenCall = (status?: string | null) => status === 'accepted' || status === 'running'
export interface ActivationCollection { items: FunctionActivation[]; page?: { total?: number; after?: string } }
export interface ActivationLog { activationId: string; lines: string[]; truncated: boolean; policy?: ActivationPolicy }
export interface ActivationResult { activationId: string; status: string; result?: unknown; contentType?: string; policy?: ActivationPolicy }
export interface InvocationAccepted {
  invocationId: string
  resourceId: string
  status: string
  acceptedAt: string
  activationId?: string
  result?: unknown
  contentType?: string
  logs?: string[]
  durationMs?: number
  activationPolicy?: ActivationPolicy
}
export interface MutationAccepted { warnings?: { code: string; message?: string }[]; buildId?: string; requestId?: string; resourceId?: string; status?: string; correlationId?: string; acceptedAt?: string }
export interface RollbackAccepted { buildId?: string; requestId: string; resourceId: string; requestedVersionId: string; status: string; correlationId: string; acceptedAt: string }
export type ResponseMode = 'accepted' | 'wait_for_result'

export interface DeployDraft { nativeEngine?: boolean; actionName: string; runtime: string; entrypoint: string; inlineCode: string; timeoutMs: string; memoryMb: string; environment?: string; secrets?: string[]; allowedHosts?: string[] }

// What a failed request keeps for display: the status picks the copy, the ids go to the error panel.
export interface Failure { status?: number; code?: string; message?: string; reason?: string; requestId?: string }
export function failureOf(cause: unknown): Failure {
  const error = (cause && typeof cause === 'object' ? cause : {}) as Partial<ApiError>
  return { status: typeof error.status === 'number' ? error.status : undefined, message: typeof error.message === 'string' ? error.message : undefined, reason: typeof error.reason === 'string' ? error.reason : error.detail && typeof error.detail === 'object' && !Array.isArray(error.detail) && typeof error.detail.reason === 'string' ? error.detail.reason : undefined, code: typeof error.code === 'string' ? error.code : undefined, requestId: error.requestId ?? error.correlationId }
}
export const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === 'AbortError'

// Legacy ConsoleFunctionsPage.tsx:385-390: a fresh key per operation, replaced only after success.
export function buildIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `fn_${Date.now()}`
}

const workspaceBase = (workspaceId: string) => `/v1/functions/workspaces/${enc(workspaceId)}`
const actionBase = (resourceId: string) => `/v1/functions/actions/${enc(resourceId)}`
const activationBase = (resourceId: string, activationId: string) => `${actionBase(resourceId)}/activations/${enc(activationId)}`

// Legacy :525-545 loads the inventory and falls back to the actions collection on any inventory failure.
export async function loadInventory(workspaceId: string, signal?: AbortSignal): Promise<FunctionInventory> {
  try {
    return await requestConsoleSessionJson<FunctionInventory>(`${workspaceBase(workspaceId)}/inventory`, { signal })
  } catch (first) {
    if (isAbort(first)) throw first
    try {
      const fallback = await requestConsoleSessionJson<{ items: FunctionAction[] }>(`${workspaceBase(workspaceId)}/actions?page[size]=50`, { signal })
      return { workspaceId, actions: fallback.items ?? [], counts: { actions: fallback.items?.length ?? 0 } }
    } catch (second) {
      throw new InventoryError(first, second)
    }
  }
}
// Both sources failed; the copy is chosen from the fallback error first (legacy :542).
export class InventoryError extends Error {
  constructor(readonly inventory: unknown, readonly fallback: unknown) { super('inventory unavailable') }
}

// Source builds (non-production beta): the server answers 404 when the switch is off.
// 'preparing': built, and waiting for the workers to prepare it while the previous version answers.
export type BuildStatus = 'queued' | 'building' | 'preparing' | 'succeeded' | 'failed'
export interface FunctionBuild {
  buildId: string
  status: BuildStatus
  code?: string | null
  message?: string | null
  line?: number | null
  revisionId?: string | null
  versionNumber?: number | null
  createdAt?: string
  finishedAt?: string | null
  previousVersionServing?: boolean
  // Present when a pools file is configured and no Functions pool serves this workspace.
  noFunctionsPool?: boolean
}
export interface BuildCollection { items: FunctionBuild[]; servingRevisionId?: string | null; preparingVersionNumber?: number | null; activeVersionNumber?: number | null }
export const isSourceRuntime = (action?: Partial<Pick<FunctionAction, 'execution' | 'nativeEngine'>> | null) => /^python(?:[:\-]|$)/.test(action?.execution?.runtime ?? '') || action?.nativeEngine === true
export const isPythonRuntime = (action?: Pick<FunctionAction, 'execution'> | null) => /^python(?:[:\-]|$)/.test(action?.execution?.runtime ?? '')
export const buildInProgress = (build?: FunctionBuild | null) => build?.status === 'queued' || build?.status === 'building' || build?.status === 'preparing'
export const listBuilds = (resourceId: string, signal?: AbortSignal) => requestConsoleSessionJson<BuildCollection>(`${actionBase(resourceId)}/builds`, { signal })

export const getAction = (resourceId: string, signal?: AbortSignal) => requestConsoleSessionJson<FunctionAction>(actionBase(resourceId), { signal })
export const listVersions = (resourceId: string, signal?: AbortSignal) => requestConsoleSessionJson<VersionCollection>(`${actionBase(resourceId)}/versions?page[size]=50`, { signal })
export const listActivations = (resourceId: string, signal?: AbortSignal) => requestConsoleSessionJson<ActivationCollection>(`${actionBase(resourceId)}/activations?page[size]=50`, { signal })
export const getActivation = (resourceId: string, activationId: string, signal?: AbortSignal) => requestConsoleSessionJson<FunctionActivation>(activationBase(resourceId, activationId), { signal })
export const getActivationLogs = (resourceId: string, activationId: string, signal?: AbortSignal) => requestConsoleSessionJson<ActivationLog>(`${activationBase(resourceId, activationId)}/logs`, { signal })
export const getActivationResult = (resourceId: string, activationId: string, signal?: AbortSignal) => requestConsoleSessionJson<ActivationResult>(`${activationBase(resourceId, activationId)}/result`, { signal })

export function invokeFunction(resourceId: string, parameters: Record<string, unknown>, responseMode: ResponseMode, key: string) {
  return requestConsoleSessionJson<InvocationAccepted>(`${actionBase(resourceId)}/invocations`, {
    method: 'POST',
    body: { parameters, responseMode, idempotencyScope: 'request' } as JsonValue,
    headers: { 'Idempotency-Key': key },
  })
}

export const usesNativeLimits = (draft: DeployDraft, languages: readonly SourceLanguage[] = []) =>
  draft.nativeEngine && (draft.runtime === 'python:3.12' || languages.some(language => language.runtimeIds.includes(draft.runtime)))

// Legacy :792-824. Empty limits are omitted from the serialised body.
export function deployFunction(mode: 'create' | 'edit', ctx: { tenantId: string; workspaceId: string; resourceId: string | null; activationPolicy?: ActivationPolicy; secretReferences?: FunctionAction['secretReferences'] }, draft: DeployDraft, key: string, languages: readonly SourceLanguage[] = []) {
  const timeoutMs = draft.timeoutMs.trim() ? Number(draft.timeoutMs) : undefined
  const memoryMb = draft.memoryMb.trim() ? Number(draft.memoryMb) : undefined
  // A deployment replaces the whole list, so the names it keeps are always sent, with their env mapping.
  const secrets = (draft.nativeEngine ? draft.secrets ?? [] : []).map((name) => {
    const env = ctx.secretReferences?.find((ref) => ref.secretName === name)?.mountAlias
    return env ? { name, env } : { name }
  })
  const body = {
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    actionName: draft.actionName.trim(),
    activationPolicy: ctx.activationPolicy ?? { mode: 'workspace_default' },
    execution: { ...(draft.nativeEngine ? { allowedHosts: (draft.allowedHosts ?? []).map(host => host.trim()).filter(Boolean) } : {}), ...(usesNativeLimits(draft, languages) && (mode === 'edit' || draft.environment?.trim()) ? { environment: draft.environment?.trim() ? JSON.parse(draft.environment) : {} } : {}), runtime: draft.runtime.trim(), entrypoint: draft.entrypoint.trim(), limits: { timeoutMs, memoryMb }, ...(secrets.length ? { secrets } : {}) },
    source: { kind: 'inline_code', inlineCode: draft.inlineCode, entryFile: 'index.js' },
  }
  return requestConsoleSessionJson<MutationAccepted>(mode === 'create' ? '/v1/functions/actions' : actionBase(ctx.resourceId ?? ''), {
    method: mode === 'create' ? 'POST' : 'PATCH',
    body: body as unknown as JsonValue,
    headers: { 'Idempotency-Key': key },
  })
}

// Request payload value, not display copy: it is sent verbatim in every locale, as the legacy page does.
export const ROLLBACK_REASON = 'Reversión iniciada desde la consola'

export function rollbackFunction(resourceId: string, versionId: string, reason: string, key: string) {
  return requestConsoleSessionJson<RollbackAccepted>(`${actionBase(resourceId)}/rollback`, {
    method: 'POST',
    body: { versionId, reason } as JsonValue,
    headers: { 'Idempotency-Key': key },
  })
}

// Legacy functionsApi.ts:145-150.
export const deleteFunction = (resourceId: string, key: string) =>
  requestConsoleSessionJson<MutationAccepted>(actionBase(resourceId), { method: 'DELETE', headers: { 'Idempotency-Key': key } })

// Scope checks also cover detail responses; server authorization remains authoritative.
export function scopedAction(action: FunctionAction, tenantId: string, workspaceId: string): FunctionAction {
  if (action.tenantId !== tenantId || action.workspaceId !== workspaceId) throw { status: 404 }
  return action
}
export function scopedInventory(data: FunctionInventory, tenantId: string, workspaceId: string): FunctionInventory {
  const actions = data.actions.filter((action) => action.tenantId === tenantId && action.workspaceId === workspaceId)
  return actions.length === data.actions.length ? data : { workspaceId, actions, counts: { actions: actions.length } }
}
export function functionState(action: FunctionAction, builds?: BuildCollection | null) {
  if (action.status === 'deletion_pending') return action.status
  if (action.runtimeDependency?.state === 'disabled') return 'disabled'
  const state = action.provisioning?.state ?? action.status
  if (state && ['disabled', 'deploying', 'provisioning', 'degraded', 'suspended', 'unavailable'].includes(state.toLowerCase().trim())) return state
  // A first deployment is routed while it is prepared: it is not shown as active yet.
  const latest = builds?.items[0] ?? action.latestBuild
  if (latest?.status === 'preparing' && !latest.previousVersionServing) return 'preparing'
  if (hasNoServingVersion(action, builds)) {
    return (builds?.items[0] ?? action.latestBuild)?.status === 'failed' ? 'build_failed' : 'building'
  }
  return state
}

export function hasNoServingVersion(action: Partial<Pick<FunctionAction, 'execution' | 'nativeEngine' | 'activeVersionId' | 'servingRevisionId'>> & { latestBuild?: Pick<FunctionBuild, 'previousVersionServing'> | null }, builds?: BuildCollection | null) {
  // Explicit build metadata also identifies source Functions when nativeEngine is omitted.
  if (!isSourceRuntime(action) && action.servingRevisionId === undefined && action.latestBuild === undefined) return false
  const latest = builds?.items[0] ?? action.latestBuild
  if (latest?.previousVersionServing || (!latest && action.activeVersionId != null)) return false
  const serving = builds ? builds.servingRevisionId : action.servingRevisionId
  return (serving === null || (serving === undefined && action.activeVersionId === null)) && !builds?.items[0]?.previousVersionServing
}

// What a version row shows: the version being prepared says so, and "active" needs a serving version.
export function versionState(row: Pick<FunctionVersion, 'status' | 'versionNumber'>, action: FunctionAction | null, builds?: BuildCollection | null) {
  if (!action) return row.status
  const latest = builds?.items[0] ?? action.latestBuild
  if (latest?.status === 'preparing' && latest.versionNumber != null && latest.versionNumber === row.versionNumber) return 'preparing'
  return row.status?.toLowerCase() === 'active' && hasNoServingVersion(action, builds) ? functionState(action, builds) : row.status
}

// The sentence for a version being prepared, as a catalog key and its values. "active" is the number of
// the version that answers meanwhile; a first deployment has none.
export function preparationMessage(build: { versionNumber?: number | null; previousVersionServing?: boolean }, active?: number | null) {
  const version = build.versionNumber
  if (version == null) return { key: 'preparingUnnumbered', values: {} }
  if (!build.previousVersionServing) return { key: 'preparingFirst', values: { version } }
  return active == null ? { key: 'preparingPrevious', values: { version } } : { key: 'preparingAnswers', values: { version, active } }
}

export function sourceBuildBlocked(inventory: Pick<FunctionInventory, 'canBuildFromSource' | 'sourceLanguages'> | null | undefined, runtime: string) {
  return inventory?.canBuildFromSource === false && (!runtime || !!inventory.sourceLanguages?.some(language => language.runtimeIds.includes(runtime)));
}

export const DEFAULT_FUNCTION_RUNTIMES = ['nodejs:20', 'nodejs:18', 'python:3.12']
