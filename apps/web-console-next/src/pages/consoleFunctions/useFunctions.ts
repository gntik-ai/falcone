import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_FUNCTION_RUNTIMES, sourceBuildBlocked, usesNativeLimits, functionState, isOpenCall, scopedAction, scopedInventory, buildIdempotencyKey, buildInProgress, deleteFunction, deployFunction, failureOf, getAction, getActivation, getActivationLogs, getActivationResult, invokeFunction, isSourceRuntime, listActivations, listBuilds, listVersions, loadInventory,
  rollbackFunction, ROLLBACK_REASON, InventoryError,
  type SourceLanguage, type ActivationCollection, type ActivationLog, type BuildCollection, type ActivationResult, type DeployDraft, type Failure, type FunctionAction, type FunctionActivation, type FunctionInventory, type InvocationAccepted,
  type MutationAccepted, type ResponseMode, type RollbackAccepted, type VersionCollection,
} from './api'
import { useFunctionPermissions } from '../../shell/permissions'
import { isMappedStatus, writeDisabledKey } from './copy'

export type Tab = 'detail' | 'versions' | 'activations' | 'triggers' | 'invoke' | 'deploy'
export const TABS: readonly Tab[] = ['detail', 'versions', 'activations', 'triggers', 'invoke', 'deploy']
export type ActivationPart = 'activation' | 'logs' | 'result'
export type Notice = { kind: 'deployed' | 'created' | 'invoked' | 'rolledBack' | 'deleted'; name?: string }

// A read section: its own phase, data and failure, so one failing never touches another. A retry keeps the
// failure on screen (retrying) until the request settles, so keyboard focus stays on the retry button.
export interface Sect<T> { phase: 'idle' | 'loading' | 'ok' | 'error'; data: T | null; failure: Failure | null; retrying: boolean }
const idle = <T,>(): Sect<T> => ({ phase: 'idle', data: null, failure: null, retrying: false })

function useSect<T>() {
  const [state, setState] = useState<Sect<T>>(idle<T>())
  const token = useRef(0)
  const run = useCallback(async (load: () => Promise<T>, options: { retry?: boolean; silent?: boolean; keepOnError?: boolean; failure?: (cause: unknown) => Failure } = {}): Promise<T | null> => {
    const mine = ++token.current
    // silent: a background refresh. What is on screen stays until new data arrives.
    if (!options.silent) setState((current) => ({ phase: 'loading', data: options.retry ? current.data : null, failure: options.retry ? current.failure : null, retrying: Boolean(options.retry) }))
    try {
      const data = await load()
      if (token.current !== mine) return null
      setState({ phase: 'ok', data, failure: null, retrying: false })
      return data
    } catch (cause) {
      // A superseded request never overwrites the section that replaced it.
      if (token.current !== mine) return null
      // keepOnError: a failed refresh keeps the last known data so the caller can retry.
      if (!options.silent) setState((current) => ({ phase: 'error', data: options.keepOnError && options.retry ? current.data : null, failure: (options.failure ?? failureOf)(cause), retrying: false }))
      return null
    }
  }, [])
  const reset = useCallback(() => { token.current += 1; setState(idle<T>()) }, [])
  return [state, run, reset] as const
}

// Reads while needed, until a read says it is done. After a failure on screen the first one waits, so it can be seen.
function useReadUntilDone(needed: boolean, failed: boolean, read: () => Promise<boolean>) {
  useEffect(() => {
    if (!needed) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let delay = 2000
    const attempt = async () => {
      if (await read() || stopped) return
      timer = setTimeout(() => void attempt(), delay)
      delay = Math.min(delay * 2, 30000)
    }
    timer = setTimeout(() => void attempt(), failed ? delay : 0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [needed, failed, read])
}

// A write: busy while in flight, the accepted result or the failure afterwards.
export interface Op<T> { busy: boolean; data: T | null; failure: Failure | null }
const idleOp = <T,>(): Op<T> => ({ busy: false, data: null, failure: null })

export type DraftIssue = { fieldId: string; message: 'required' | 'pattern' | 'settingsInvalid' | 'timeoutInvalid' | 'memoryInvalid' }
export const EMPTY_DRAFT: DeployDraft = { actionName: '', runtime: '', entrypoint: '', inlineCode: '', timeoutMs: '', memoryMb: '', environment: '', secrets: [] }
export const draftFrom = (action: FunctionAction): DeployDraft => ({
  nativeEngine: action.nativeEngine === true,
  environment: action.execution?.environment ? JSON.stringify(action.execution.environment, null, 2) : '',
  actionName: action.actionName,
  runtime: action.execution?.runtime ?? '',
  entrypoint: action.execution?.entrypoint ?? '',
  inlineCode: action.source?.inlineCode ?? '',
  allowedHosts: action.execution?.allowedHosts ?? [],
  secrets: action.secretReferences?.map((ref) => ref.secretName) ?? [],
  timeoutMs: action.execution?.limits?.timeoutMs ? String(action.execution.limits.timeoutMs) : '',
  memoryMb: action.execution?.limits?.memoryMb ? String(action.execution.limits.memoryMb) : '',
})
export const FIELD_IDS = { actionName: 'functions-action-name', runtime: 'functions-runtime', entrypoint: 'functions-entrypoint', timeoutMs: 'functions-timeout-ms', memoryMb: 'functions-memory-mb', inlineCode: 'functions-inline-code' } as const

export { usesNativeLimits } from './api'

// Legacy :781-790: required fields, then the name pattern. The summary lists every problem, so all are collected.
export function validateDraft(draft: DeployDraft, languages: readonly SourceLanguage[] = []): DraftIssue[] {
  const issues: DraftIssue[] = (['actionName', 'runtime', 'entrypoint'] as const)
    .filter((field) => !draft[field].trim())
    .map((field) => ({ fieldId: FIELD_IDS[field], message: 'required' }))
  if (usesNativeLimits(draft, languages)) {
    for (const [field, min, max, message] of [['timeoutMs', 1000, 60000, 'timeoutInvalid'], ['memoryMb', 64, 512, 'memoryInvalid']] as const) {
      const value = Number(draft[field])
      if (draft[field].trim() && (!Number.isInteger(value) || value < min || value > max)) issues.push({ fieldId: FIELD_IDS[field], message })
    }
  }
  if (usesNativeLimits(draft, languages) && draft.environment?.trim()) {
    try {
      const settings = JSON.parse(draft.environment)
      if (!settings || typeof settings !== 'object' || Array.isArray(settings) || Object.keys(settings).length > 32 || Object.entries(settings).some(([name, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /SECRET|PASSWORD|TOKEN|KEY|CREDENTIAL/i.test(name) || typeof value !== 'string' || value.includes('\0') || new TextEncoder().encode(value).length > 4096) || Object.values(settings).reduce<number>((total, value) => total + new TextEncoder().encode(value as string).length, 0) > 16384) issues.push({ fieldId: 'functions-environment', message: 'settingsInvalid' })
    } catch { issues.push({ fieldId: 'functions-environment', message: 'settingsInvalid' }) }
  }
  if (draft.actionName.trim() && !/^[a-z][a-z0-9-]{1,62}$/.test(draft.actionName.trim())) issues.push({ fieldId: FIELD_IDS.actionName, message: 'pattern' })
  return issues
}

// Legacy lib/editor-ux.ts:24-35.
export function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: 'json' | 'object' } {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { ok: false, error: 'json' } }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'object' }
  return { ok: true, value: parsed as Record<string, unknown> }
}

// Legacy :457-466.
export function resolveActivationId(invocation: InvocationAccepted, collection: ActivationCollection | null): string | null {
  if (invocation.activationId) return invocation.activationId
  const match = collection?.items.find((item) => item.invocationId === invocation.invocationId)
  if (match) return match.activationId
  if (invocation.invocationId?.startsWith('act_')) return invocation.invocationId
  return collection?.items[0]?.activationId ?? null
}

// The inventory error carries both attempts; the fallback decides the copy when its status is mapped, else the first attempt does.
const inventoryFailure = (cause: unknown): Failure => {
  if (!(cause instanceof InventoryError)) return failureOf(cause)
  const fallback = failureOf(cause.fallback)
  const first = failureOf(cause.inventory)
  return isMappedStatus(fallback.status) || !isMappedStatus(first.status) ? fallback : first
}

interface Options { tenantId: string; workspaceId: string; notify: (notice: Notice) => void; linkedResourceId?: string | null; linkedActivationId?: string | null }

export function useFunctions({ tenantId, workspaceId, notify, linkedResourceId, linkedActivationId }: Options) {
  const [inventory, runInventory] = useSect<FunctionInventory>()
  const [detail, runDetail, resetDetail] = useSect<FunctionAction>()
  const [versions, runVersions, resetVersions] = useSect<VersionCollection>()
  const [activations, runActivations, resetActivations] = useSect<ActivationCollection>()
  const [builds, runBuilds, resetBuilds] = useSect<BuildCollection>()
  const [activation, runActivation, resetActivation] = useSect<FunctionActivation>()
  const [logs, runLogs, resetLogs] = useSect<ActivationLog>()
  const [result, runResult, resetResult] = useSect<ActivationResult>()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<'create' | 'edit'>('edit')
  const [tab, setTab] = useState<Tab>('detail')
  const [activationId, setActivationId] = useState<string | null>(null)
  const [rollbackTarget, setRollbackTarget] = useState<string | null>(null)
  const [parametersJson, setParametersJson] = useState('{}')
  const [responseMode, setResponseMode] = useState<ResponseMode>('accepted')
  const [invokeOp, setInvokeOp] = useState<Op<InvocationAccepted> & { validation: 'json' | 'object' | null }>({ ...idleOp<InvocationAccepted>(), validation: null })
  const [deployOp, setDeployOp] = useState<Op<MutationAccepted>>(idleOp<MutationAccepted>())
  const [rollbackOp, setRollbackOp] = useState<Op<RollbackAccepted>>(idleOp<RollbackAccepted>())
  const [deleteOp, setDeleteOp] = useState<{ open: boolean } & Op<MutationAccepted>>({ open: false, ...idleOp<MutationAccepted>() })
  const [draft, setDraft] = useState<DeployDraft>(EMPTY_DRAFT)
  const [issues, setIssues] = useState<DraftIssue[]>([])
  const [submitCount, setSubmitCount] = useState(0)
  const [notice, setNotice] = useState<Notice | null>(null)

  // Invoke submissions get a new key; Retry retains the original request and key.
  // Deploy and rollback keep their keys after a failed attempt, until success.
  // A delete key belongs to one resource.
  const invokeRequest = useRef<{ id: string; input: Record<string, unknown>; mode: ResponseMode; key: string } | null>(null)
  const deployKey = useRef('')
  const rollbackKey = useRef('')
  const deleteKey = useRef<{ resourceId: string; key: string } | null>(null)
  const keyOf = (ref: { current: string }) => (ref.current ||= buildIdempotencyKey())
  const selected = useRef<string | null>(null)
  selected.current = selectedId
  const started = useRef(false)

  const loadInventoryNow = useCallback((retry = false) => runInventory(async () => scopedInventory(await loadInventory(workspaceId), tenantId, workspaceId), { retry, keepOnError: true, failure: inventoryFailure }), [runInventory, tenantId, workspaceId])
  useEffect(() => {
    // One load per workspace, also under StrictMode's repeated effect run.
    if (started.current) return
    started.current = true
    void loadInventoryNow()
  }, [loadInventoryNow])

  const selectedRow = inventory.data?.actions.find((item) => item.resourceId === selectedId) ?? null
  const effective = detail.data ?? selectedRow
  const { canMutate, canInvoke } = useFunctionPermissions(tenantId, workspaceId)
  const runtimeReason = writeDisabledKey(effective)
  const runtimeBlocked = runtimeReason !== null
  const writeReason = !canMutate ? 'roleRequired' : sourceBuildBlocked(inventory.data, draft.runtime) ? 'sourceBuildNotAllowed' : runtimeReason
  const createBlocked = !inventory.data || !canMutate || DEFAULT_FUNCTION_RUNTIMES.every(runtime => sourceBuildBlocked(inventory.data, runtime))
  const writeBlocked = writeReason !== null || !inventory.data
  const deleteBlocked = !canMutate || (runtimeBlocked && runtimeReason !== 'deletion_pending')
  const invokeUnavailable = !effective || ['building', 'build_failed'].includes(functionState(effective, builds.data) ?? '') ||
    !(builds.data?.servingRevisionId || effective.servingRevisionId || effective.activeVersionId || builds.data?.items[0]?.previousVersionServing || effective.latestBuild?.previousVersionServing)
  const baseline = mode === 'edit' && detail.data ? draftFrom(detail.data) : EMPTY_DRAFT
  const dirty = (Object.keys(baseline) as (keyof DeployDraft)[]).some((field) => JSON.stringify(draft[field]) !== JSON.stringify(baseline[field]))
  // The form follows the loaded function (legacy :670-681).
  useEffect(() => { if (mode === 'edit' && detail.data) setDraft(draftFrom(detail.data)) }, [detail.data, mode])

  const resetSelection = useCallback(() => {
    resetDetail(); resetBuilds(); resetVersions(); resetActivations(); setActivationId(null); resetActivation(); resetLogs(); resetResult()
    setInvokeOp({ ...idleOp<InvocationAccepted>(), validation: null })
    setDeployOp(idleOp<MutationAccepted>()); setRollbackTarget(null); setRollbackOp(idleOp<RollbackAccepted>())
    setDraft(EMPTY_DRAFT); setIssues([]); setTab('detail')
  }, [resetDetail, resetBuilds, resetVersions, resetActivations, resetActivation, resetLogs, resetResult])

  const loadDetail = useCallback((id: string, retry = false) => runDetail(async () => scopedAction(await getAction(id), tenantId, workspaceId), { retry }), [runDetail, tenantId, workspaceId])
  const loadVersions = useCallback(async (id: string, retry = false) => {
    const data = await runVersions(() => listVersions(id), { retry })
    // The first eligible version is preselected on every load (legacy :563-564).
    if (data && selected.current === id) setRollbackTarget((data.items ?? []).find((item) => item.rollbackEligible)?.versionId ?? null)
    return data
  }, [runVersions])
  // Builds exist only for native source Functions and only while the installation enables source builds: a 404 means none.
  const loadBuilds = useCallback((id: string, retry = false) => runBuilds(async () => {
    try { return await listBuilds(id) } catch (cause) {
      if (failureOf(cause).status === 404) return { items: [] }
      throw cause
    }
  }, { retry, keepOnError: true }), [runBuilds])
  const loadActivations = useCallback((id: string, retry = false) => runActivations(() => listActivations(id), { retry }), [runActivations])

  // The build state follows the loaded Function; a running build is polled and, once it succeeds, the detail and versions reload.
  const latestBuild = builds.data?.items[0] ?? null
  const latestStatus = latestBuild?.status
  const pythonId = isSourceRuntime(detail.data) ? detail.data?.resourceId ?? null : null
  useEffect(() => { if (pythonId && selected.current === pythonId) void loadBuilds(pythonId) }, [pythonId, loadBuilds])
  useEffect(() => {
    if (!pythonId || !buildInProgress(latestBuild) || builds.phase === 'loading') return
    const timer = setTimeout(async () => {
      const next = await loadBuilds(pythonId, true)
      if (!next || selected.current !== pythonId) return
      const status = next.items[0]?.status
      const finished = !buildInProgress(next.items[0])
      const startedPreparing = status === 'preparing' && latestStatus !== 'preparing'
      // Another deployment replaced the build between two polls, possibly in the same state.
      const replaced = next.items[0]?.buildId !== latestBuild?.buildId
      // A replaced build, and a preparation that ends either way, change which version the detail and the list name.
      if (replaced || (finished && (status === 'succeeded' || latestStatus === 'preparing'))) {
        void loadDetail(pythonId, true); void loadVersions(pythonId, true)
      } else if (startedPreparing) void loadVersions(pythonId, true)
      if (replaced || finished || startedPreparing) void loadInventoryNow(true)
    }, 3000)
    return () => clearTimeout(timer)
  // The poll restarts whenever the latest build or its state changes.
  }, [pythonId, latestBuild?.buildId, latestStatus, builds.data, builds.phase, loadBuilds, loadDetail, loadVersions, loadInventoryNow])

  // Rows nobody has selected also change from "being prepared" without a reload.
  const polledId = pythonId && buildInProgress(latestBuild) ? pythonId : null
  const rowBeingPrepared = inventory.data?.actions.some((item) => item.resourceId !== polledId && item.latestBuild?.status === 'preparing') ?? false
  useEffect(() => {
    if (!rowBeingPrepared || inventory.phase === 'loading') return
    const timer = setTimeout(() => void loadInventoryNow(true), 3000)
    return () => clearTimeout(timer)
  }, [rowBeingPrepared, inventory.data, inventory.phase, loadInventoryNow])

  const select = (id: string) => {
    setNotice(null); setMode('edit'); setSelectedId(id); resetSelection()
    void loadDetail(id); void loadVersions(id)
  }
  const openCreate = () => {
    setNotice(null); setSelectedId(null); resetSelection(); setMode('create'); setTab('deploy')
  }

  // Activation metadata, logs and result settle independently (legacy :649-665) and retry one at a time.
  const loadPart = useCallback((part: ActivationPart, id: string, actionId: string, retry = false) => {
    if (part === 'activation') return runActivation(() => getActivation(actionId, id), { retry })
    if (part === 'logs') return runLogs(() => getActivationLogs(actionId, id), { retry })
    return runResult(() => getActivationResult(actionId, id), { retry })
  }, [runActivation, runLogs, runResult])
  const openActivation = useCallback((id: string) => {
    const actionId = selected.current
    if (!actionId) return
    setActivationId(id)
    for (const part of ['activation', 'logs', 'result'] as const) void loadPart(part, id, actionId)
  }, [loadPart])
  const openedLink = useRef('')
  useEffect(() => {
    if (!linkedResourceId || !linkedActivationId) return
    const key = `${tenantId}/${workspaceId}/${linkedResourceId}/${linkedActivationId}`
    if (openedLink.current === key) return
    openedLink.current = key
    setMode('edit'); setSelectedId(linkedResourceId); resetSelection()
    void loadVersions(linkedResourceId)
    void loadDetail(linkedResourceId).then((action) => {
      if (!action || openedLink.current !== key || selected.current !== linkedResourceId) return
      setTab('activations'); setActivationId(linkedActivationId)
      void loadActivations(linkedResourceId)
      for (const part of ['activation', 'logs', 'result'] as const) void loadPart(part, linkedActivationId, linkedResourceId)
    })
  }, [linkedResourceId, linkedActivationId, tenantId, workspaceId, resetSelection, loadDetail, loadVersions, loadActivations, loadPart])

  // An accepted call runs in the background: the list and the open activation are read again until it ends.
  const listOpen = activations.phase === 'ok' && Boolean(activations.data?.items.some((item) => isOpenCall(item.status)))
  const activationOpen = activation.phase === 'ok' && isOpenCall(activation.data?.status)
  useEffect(() => {
    if (!selectedId || (!listOpen && !activationOpen)) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await Promise.all([
        listOpen ? runActivations(() => listActivations(selectedId), { silent: true }) : null,
        activationOpen && activationId ? runActivation(() => getActivation(selectedId, activationId), { silent: true }) : null,
      ])
      if (!stopped) timer = setTimeout(() => void poll(), 2000)
    }
    timer = setTimeout(() => void poll(), 2000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [selectedId, activationId, listOpen, activationOpen, runActivations, runActivation])
  // Logs and result are written when a call ends, and their first reads may have been made before that, whatever
  // the activation read says. Once it ended, each is read until that part has its final answer: log lines, or
  // any read made now; a result that is not "pending".
  const callKey = selectedId && activationId ? `${selectedId}/${activationId}` : null
  const callEnded = Boolean(callKey) && activation.phase === 'ok' && !isOpenCall(activation.data?.status)
  const settled = (part: Sect<unknown>) => part.phase === 'ok' || part.phase === 'error'
  const [finalLogsFor, setFinalLogsFor] = useState<string | null>(null)
  const logsMissing = callEnded && settled(logs) && !logs.data?.lines?.length && finalLogsFor !== callKey
  const resultMissing = callEnded && settled(result) && (result.phase === 'error' || result.data?.status === 'pending')
  const readFinalLogs = useCallback(async () => {
    if (!selectedId || !activationId) return true
    const read = await runLogs(() => getActivationLogs(selectedId, activationId), { silent: true })
    if (read) setFinalLogsFor(`${selectedId}/${activationId}`)
    return Boolean(read)
  }, [selectedId, activationId, runLogs])
  const readFinalResult = useCallback(async () => {
    if (!selectedId || !activationId) return true
    const read = await runResult(() => getActivationResult(selectedId, activationId), { silent: true })
    return Boolean(read) && read?.status !== 'pending'
  }, [selectedId, activationId, runResult])
  useReadUntilDone(logsMissing, logs.phase === 'error', readFinalLogs)
  useReadUntilDone(resultMissing, result.phase === 'error', readFinalResult)

  const retryPart = (part: ActivationPart) => { if (selectedId && activationId) void loadPart(part, activationId, selectedId, true) }

  const changeTab = (next: Tab) => {
    setTab(next)
    if (next === 'activations' && selectedId && activations.phase === 'idle') void loadActivations(selectedId)
    if (next === 'versions' && selectedId && versions.phase === 'idle') void loadVersions(selectedId)
  }

  const invoke = async (retry = false) => {
    const id = selectedId
    if (!id || invokeOp.busy || runtimeBlocked || invokeUnavailable || !canInvoke) return
    if (!retry || invokeRequest.current?.id !== id) {
      const parsed = parametersJson.trim() ? parseJsonObject(parametersJson) : { ok: true as const, value: {} }
      if (!parsed.ok) { setInvokeOp({ ...idleOp<InvocationAccepted>(), validation: parsed.error }); return }
      invokeRequest.current = { id, input: parsed.value, mode: responseMode, key: buildIdempotencyKey() }
    }
    const request = invokeRequest.current!
    setInvokeOp({ ...idleOp<InvocationAccepted>(), busy: true, validation: null })
    try {
      const data = await invokeFunction(id, request.input, request.mode, request.key)
      invokeRequest.current = null
      setInvokeOp({ ...idleOp<InvocationAccepted>(), data, validation: null })
      notify({ kind: 'invoked' })
      const refreshed = await loadActivations(id)
      const next = resolveActivationId(data, refreshed)
      if (next && selected.current === id) { openActivation(next); setTab('activations') }
    } catch (cause) {
      setInvokeOp({ ...idleOp<InvocationAccepted>(), failure: failureOf(cause), validation: null })
    }
  }

  const submitDeploy = async () => {
    if (deployOp.busy || writeBlocked) return
    setSubmitCount((count) => count + 1)
    const found = validateDraft(draft, inventory.data?.sourceLanguages)
    setIssues(found)
    if (found.length) return
    setDeployOp({ ...idleOp<MutationAccepted>(), busy: true })
    const creating = mode === 'create'
    try {
      const data = await deployFunction(mode, { tenantId, workspaceId, resourceId: selectedId, activationPolicy: detail.data?.activationPolicy, secretReferences: mode === 'edit' ? detail.data?.secretReferences : undefined }, draft, keyOf(deployKey), inventory.data?.sourceLanguages)
      deployKey.current = ''
      setDeployOp({ ...idleOp<MutationAccepted>(), data })
      notify({ kind: creating ? 'created' : 'deployed', name: draft.actionName.trim() })
      await loadInventoryNow()
      const resourceId = data.resourceId ?? selected.current
      if (resourceId) {
        if (creating) { setMode('edit'); setSelectedId(resourceId); resetSelection(); setNotice({ kind: 'created', name: draft.actionName.trim() }); void loadVersions(resourceId) }
        await loadDetail(resourceId)
        if (!creating) void loadVersions(resourceId)
      }
    } catch (cause) {
      setDeployOp({ ...idleOp<MutationAccepted>(), failure: failureOf(cause) })
    }
  }
  const discardDraft = () => { setDraft(baseline); setIssues([]) }

  const rollback = async () => {
    const id = selectedId
    if (!id || !rollbackTarget || rollbackOp.busy || writeBlocked) return
    setRollbackOp({ ...idleOp<RollbackAccepted>(), busy: true })
    try {
      const data = await rollbackFunction(id, rollbackTarget, ROLLBACK_REASON, keyOf(rollbackKey))
      rollbackKey.current = ''
      setRollbackOp({ ...idleOp<RollbackAccepted>(), data })
      notify({ kind: 'rolledBack' })
      await Promise.all([loadDetail(id), loadVersions(id)])
      if (data.buildId) await loadBuilds(id)
    } catch (cause) {
      setRollbackOp({ ...idleOp<RollbackAccepted>(), failure: failureOf(cause) })
    }
  }

  const openDelete = () => { if (effective && selectedId && !deleteBlocked) setDeleteOp({ open: true, ...idleOp<MutationAccepted>() }) }
  const closeDelete = () => { if (!deleteOp.busy) setDeleteOp({ open: false, ...idleOp<MutationAccepted>() }) }
  const confirmDelete = async () => {
    const action = effective
    if (!action || !selectedId || deleteOp.busy || deleteBlocked) return
    if (deleteKey.current?.resourceId !== action.resourceId) deleteKey.current = { resourceId: action.resourceId, key: buildIdempotencyKey() }
    setDeleteOp({ open: true, ...idleOp<MutationAccepted>(), busy: true })
    try {
      await deleteFunction(action.resourceId, deleteKey.current.key)
      deleteKey.current = null
      setDeleteOp({ open: false, ...idleOp<MutationAccepted>() })
      setSelectedId(null); resetSelection(); setMode('edit')
      setNotice({ kind: 'deleted', name: action.actionName })
      notify({ kind: 'deleted', name: action.actionName })
      void loadInventoryNow()
    } catch (cause) {
      // The key stays: a retry after any failed attempt resends it for this resource.
      setDeleteOp({ open: true, ...idleOp<MutationAccepted>(), failure: failureOf(cause) })
    }
  }

  return {
    tenantId, workspaceId, canMutate, createBlocked,
    inventory, detail, builds, versions, activations, activation, logs, result,
    selectedId, selectedRow, effective, mode, tab, activationId, rollbackTarget, parametersJson, responseMode,
    invokeOp, deployOp, rollbackOp, deleteOp, draft, issues, submitCount, notice, writeReason, writeBlocked, deleteBlocked, runtimeBlocked, runtimeReason, invokeUnavailable, canInvoke, dirty,
    activationIdFor: (invocation: InvocationAccepted) => resolveActivationId(invocation, activations.data),
    setDraft, setParametersJson, setResponseMode, setRollbackTarget, setNotice,
    select, openCreate, changeTab, openActivation, retryPart, invoke, submitDeploy, discardDraft, rollback, openDelete, closeDelete, confirmDelete,
    retryInventory: () => loadInventoryNow(true),
    retryDetail: () => { if (selectedId) void loadDetail(selectedId, true) },
    retryVersions: () => { if (selectedId) void loadVersions(selectedId, true) },
    retryActivations: () => { if (selectedId) void loadActivations(selectedId, true) },
  }
}

export type Fn = ReturnType<typeof useFunctions>
