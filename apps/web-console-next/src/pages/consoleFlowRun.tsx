import { formatStepId } from './consoleFlowRun/formatStepId'
import { usePublishFlowName } from '../shell/useFlowName'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams } from 'react-router-dom'
import { CanvasLayout, EmptyState, I18nProvider, LiveAnnouncer, StatusDot, StatusTag, Text, ToastProvider, useAnnounce } from '@gntik-ai/ui'
import { InlineCallout, PageHeader } from '@gntik-ai/blocks'
import { useConsoleContext } from '../shell/context'
import { usePermissions } from '../shell/permissions'
import i18n from '../i18n'
import es from '../locales/es/pages.console-flow-run-page.json'
import en from '../locales/en/pages.console-flow-run-page.json'
import { getExecution, getFlow, getVersionInputs, isTerminalExecution, type ExecutionDetail, type FlowDefinitionRecord } from './consoleFlowRun/api'
import { Actions, type WaitingApprovalNode } from './consoleFlowRun/Actions'
import { Decisions } from './consoleFlowRun/Decisions'
import { Loading, LoadFailure, WorkspaceGate, runsHref } from './consoleFlowRun/chrome'
import { Inspector, inspectorHeadingId } from './consoleFlowRun/Inspector'
import { LocalizedToaster, failureFrom, type Failure } from './consoleFlowRun/notify'
import { RunCanvas, focusRunNode } from './consoleFlowRun/RunCanvas'
import { mergeStatuses, runStatusTones, staticStatusesFromDetail, type NodeStatusSnapshot } from './consoleFlowRun/status'
import { useFlowRunStream } from './consoleFlowRun/stream'
import './consoleFlowRun/page.css'

i18n.addResourceBundle('es', 'pages.console-flow-run-page', es)
i18n.addResourceBundle('en', 'pages.console-flow-run-page', en)

function RunView({ workspaceId, flowId, executionId }: { workspaceId: string; flowId: string; executionId: string }) {
  const { t } = useTranslation('pages.console-flow-run-page')
  const navigate = useNavigate()
  const announce = useAnnounce()
  const layout = useRef<HTMLDivElement>(null)
  const [record, setRecord] = useState<FlowDefinitionRecord | null>(null)
  usePublishFlowName(workspaceId, flowId, record?.name)
  const [detail, setDetail] = useState<ExecutionDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [focusRequest, setFocusRequest] = useState(0)
  const restoreFocus = useRef<string | null>(null)
  const latestLoad = useRef(0)
  // StrictMode replays the first effect; the replay shares the first request instead of repeating it.
  const firstRequest = useRef<Promise<[FlowDefinitionRecord, ExecutionDetail]> | null>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const load = useCallback(async (first = false) => {
    const ticket = ++latestLoad.current
    setLoading(true); setFailure(null)
    try {
      const request = () => Promise.all([getFlow(workspaceId, flowId), getExecution(workspaceId, flowId, executionId).then(async (execution) => {
        if (execution.input === null && execution.version != null) {
          try {
            const pinned = await getVersionInputs(workspaceId, flowId, execution.version)
            if (pinned.definition && Object.keys(pinned.definition.inputs ?? {}).length === 0) return { ...execution, input: {} }
          } catch { /* An unreadable version leaves the original input unknown. */ }
        }
        return execution
      })])
      const [flow, execution] = await (first ? (firstRequest.current ??= request()) : request())
      if (!mounted.current || ticket !== latestLoad.current) return
      setRecord(execution.definition ? { ...flow, definition: execution.definition } : flow); setDetail(execution)
    } catch (cause) {
      if (mounted.current && ticket === latestLoad.current) setFailure(failureFrom(cause))
    } finally {
      if (mounted.current && ticket === latestLoad.current) setLoading(false)
    }
  }, [workspaceId, flowId, executionId])
  useEffect(() => { void load(true) }, [load])

  const terminal = isTerminalExecution(detail?.status)
  const stream = useFlowRunStream({
    workspaceId, executionId, enabled: detail !== null && !terminal,
    // One polite announcement per live status change.
    onStatusChange: (nodeId, status) => announce(t('nodeStatusChanged', { node: nodeId, status: t(`nodeStatus.${status}`, { defaultValue: status }) }), 'polite'),
  })
  // Refresh aggregate loop data after live item changes; keep bursts to one read.
  const hasLoop = record?.definition?.nodes?.some(node => node.type === 'map' || node.onError !== undefined) === true
  useEffect(() => {
    if (!hasLoop || terminal || (stream.nodeStatuses.size === 0 && stream.progressRevision === 0)) return
    const timer = setTimeout(() => { void load() }, 300)
    return () => clearTimeout(timer)
  }, [hasLoop, terminal, stream.nodeStatuses, stream.progressRevision, load])
  // When the stream ends the run is terminal: reload the detail for the final static render.
  useEffect(() => { if (stream.ended) void load() }, [stream.ended, load])
  const nodeStatuses = useMemo(() => terminal && detail?.nodes !== undefined ? staticStatusesFromDetail(detail) : mergeStatuses(staticStatusesFromDetail(detail), stream.nodeStatuses), [detail, stream.nodeStatuses, terminal])
  const followedLive = useRef(false)
  const announcedHandled = useRef(new Map<string, string>())
  useEffect(() => {
    if (detail && !terminal) followedLive.current = true
    for (const [nodeId, snapshot] of nodeStatuses) {
      if (snapshot.status !== 'failed' || !snapshot.handledNext) continue
      const key = `${snapshot.attemptNumber ?? ''}:${snapshot.handledNext}`
      if (announcedHandled.current.get(nodeId) === key) continue
      announcedHandled.current.set(nodeId, key)
      if (followedLive.current) announce(t('handledStatusChanged', { node: nodeId, next: snapshot.handledNext }), 'polite')
    }
  }, [detail, terminal, nodeStatuses, announce, t])
  const waitingApprovals = useMemo<WaitingApprovalNode[]>(() => {
    // A recorded decision wins over a live frame that has not caught up yet.
    return [...nodeStatuses].filter(([nodeId, snapshot]) => snapshot.status === 'waiting-approval' && !detail?.nodes?.some(node => node.nodeId === nodeId && node.decision))
      .map(([nodeId]) => ({ nodeId, signalName: nodeId }))
  }, [nodeStatuses, detail])
  const waitingApproval = waitingApprovals.find(waiting => detail?.nodes?.some(node => node.nodeId === waiting.nodeId && node.status === 'waiting-approval' && node.approvalPolicy?.canDecide !== false)) ?? waitingApprovals[0] ?? null
  const waitingDetail = detail?.nodes?.find(node => node.nodeId === waitingApproval?.nodeId)
  const approvalPolicy = waitingDetail?.approvalPolicy
  const mayDecide = usePermissions().can('flow.approval.decide')
  const canDecide = waitingDetail?.status === 'waiting-approval' && (approvalPolicy?.approvers ? approvalPolicy.canDecide === true : mayDecide && approvalPolicy?.canDecide !== false)
  // Refresh eligibility when a live step begins waiting, and the decision when it stops.
  const waitedNodeIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const previous = waitedNodeIds.current
    const current = new Set(waitingApprovals.map(node => node.nodeId))
    waitedNodeIds.current = current
    const began = [...current].some(id => !previous.has(id) && !detail?.nodes?.some(node => node.nodeId === id && node.status === 'waiting-approval'))
    const ended = [...previous].some(id => !current.has(id) && !detail?.nodes?.some(node => node.nodeId === id && node.decision))
    if (began || ended) void load()
  }, [waitingApprovals, detail, load])
  // Reminder events change no step status, so a waiting step with reminders is read again every minute.
  const remindersPending = detail?.nodes?.some(node => node.status === 'waiting-approval' && node.reminders) === true
  useEffect(() => {
    if (!remindersPending || terminal) return
    const timer = setInterval(() => { void load() }, 60_000)
    return () => clearInterval(timer)
  }, [remindersPending, terminal, load])
  const selectedDetail = useMemo(() => detail?.nodes?.find((node) => node.nodeId === selectedNodeId) ?? null, [detail, selectedNodeId])

  useEffect(() => { if (focusRequest) document.getElementById(inspectorHeadingId)?.focus() }, [focusRequest])
  useEffect(() => {
    if (selectedNodeId === null && restoreFocus.current) { focusRunNode(layout.current, restoreFocus.current); restoreFocus.current = null }
  }, [selectedNodeId])
  const select = useCallback((nodeId: string) => { setSelectedNodeId(nodeId); setInspectorOpen(true); setFocusRequest((value) => value + 1) }, [])
  // Closing returns focus to the node that opened the inspector, unless the toggle closed it.
  const close = useCallback((returnFocus: boolean) => {
    if (returnFocus) restoreFocus.current = selectedNodeId
    setSelectedNodeId(null); setInspectorOpen(false)
  }, [selectedNodeId])
  const escape = useCallback(() => { if (selectedNodeId === null) return false; close(true); return true }, [selectedNodeId, close])

  if (failure && record === null) return <LoadFailure flowId={flowId} error={failure} retry={() => void load()} />
  if (loading && record === null) return <Loading />
  const definition = record?.definition ?? null
  const runStatus = detail?.status?.trim() || 'unknown'
  const known = Object.hasOwn(runStatusTones, runStatus)
  const runLabel = known ? t(`status.${runStatus}`) : runStatus
  const connection = stream.connection
  return <CanvasLayout ref={layout} embedded={true} fullScreen={false} mainId="flow-run-canvas" mainLabel={t('title')} skipLinkLabel={t('canvas')} className="console-flow-run min-w-0" data-testid="console-flow-run-page"
    toolbar={null} smallScreenNotice={<></>}
    paletteOpen={false} defaultPaletteOpen={false} onPaletteOpenChange={undefined} paletteLabel={t('canvas')} palette={null}
    inspectorOpen={inspectorOpen} defaultInspectorOpen={false} onInspectorOpenChange={(open) => { if (open) setInspectorOpen(true); else close(false) }} inspectorLabel={t('inspector')}
    inspector={selectedNodeId ? <Inspector sourceHref={detail?.continuedFrom ? `${runsHref(flowId)}/${encodeURIComponent(detail.continuedFrom)}` : undefined} key={selectedNodeId} nodeId={selectedNodeId} detail={selectedDetail} liveStatus={(nodeStatuses.get(selectedNodeId) as NodeStatusSnapshot | undefined) ?? null} onClose={() => close(true)} />
      : <Text variant="body" tone="muted">{t('inspectorEmpty')}</Text>}
    console={null} consoleLabel={t('canvas')} consoleActions={null} consoleOpen={false} defaultConsoleOpen={false} onConsoleOpenChange={undefined}
    header={<div className="min-w-0 w-full space-y-3">
      <PageHeader as="div" wrapTitle={true} title={record?.name ?? flowId} description={t('execution', { id: executionId.slice(-32) })} breadcrumbs={[{ label: t('flows'), href: '/console/flows' }, { label: t('runs'), href: runsHref(flowId) }, { label: record?.name ?? flowId }]} status="" statuses={{}} meta={[]} tabs={null} actions={[]}
        labels={{ title: record?.name ?? flowId, description: t('execution', { id: executionId.slice(-32) }), moreActions: t('actionsLabel'), sections: t('actionsLabel') }} />
      <div className="flex min-w-0 flex-wrap items-center gap-2" title={executionId}>
        <StatusTag status={runStatus} label={runLabel} statuses={{ [runStatus]: { label: runLabel, tone: known ? runStatusTones[runStatus as keyof typeof runStatusTones] : 'neutral' } }} uppercase={false} data-testid="run-status-badge" data-status={runStatus} />
        {terminal ? <Text variant="supporting" tone="muted" data-testid="run-static-indicator">{t('staticIndicator')}</Text>
          : connection === 'live' ? <StatusDot tone="success" pulse={true} label={t('live')} data-testid="run-streaming-indicator" />
            : <StatusDot tone="neutral" pulse={false} label={t('notLive')} data-testid="run-not-live-indicator" />}
      </div>
      {detail?.parentRun && <a href={`${runsHref(detail.parentRun.flowId)}/${encodeURIComponent(detail.parentRun.executionId)}`}>{t('parentRun')}</a>}
      {detail?.continuedFrom && <p>{t('continuesRun')} <a href={`${runsHref(flowId)}/${encodeURIComponent(detail.continuedFrom)}`}>{detail.continuedFrom}</a></p>}
      {detail?.continuations?.map(id => <p key={id}>{t('continuationRun')} <a href={`${runsHref(flowId)}/${encodeURIComponent(id)}`}>{id}</a></p>)}
      {detail?.resumedFrom && <p>{t('restartSteps', { steps: detail.resumedFrom.map(id => formatStepId(id, t)).join(', ') })}</p>}
      {definition && <Actions workspaceId={workspaceId} flowId={flowId} executionId={executionId} status={detail?.status} waitingApproval={canDecide && waitingApproval ? { ...waitingApproval, form: approvalPolicy?.form } : null} replay={detail?.input != null && detail.version != null ? { input: detail.input, version: detail.version } : undefined}
        nodes={detail?.nodes} continuations={detail?.continuations} continuationPreview={detail?.continuationPreview}
        onCancelled={() => void load()} onSignalSent={() => void load()} onRetried={(id) => navigate(`${runsHref(flowId)}/${encodeURIComponent(id)}`)} />}
      {waitingApprovals.map(waiting => {
        const policy = detail?.nodes?.find(node => node.nodeId === waiting.nodeId)?.approvalPolicy
        return policy?.approvers ? <div key={waiting.nodeId}>
          <Text variant="body">{waiting.nodeId}</Text>
          <Text variant="body">{t('approval.allowed', { approvers: policy.approvers.join(', ') })}</Text>
          {(policy.canDecide !== true) && <Text variant="body">{t('approval.notAllowed')}</Text>}
        </div> : null
      })}
      <Decisions waitingNodeId={waitingApproval?.nodeId ?? null} nodes={detail?.nodes ?? []} />
      {detail && <div className="grid min-w-0 gap-3 sm:grid-cols-2">{(['input', 'result'] as const).map((key) => <section key={key} aria-label={t(`runData.${key}`)}><h2>{t(`runData.${key}`)}</h2><pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere" data-testid={`run-${key}`}>{JSON.stringify(detail[key] ?? null, null, 2)}</pre></section>)}</div>}
      {detail?.error && <section role="status"><h2>{t('error')}</h2><p>{detail.error.code === 'RUN_TIMEOUT' ? t('runTimeLimitPassed') : detail.error.message ?? detail.error.code}</p></section>}
      {detail?.onFailure !== undefined && <section><h2>{t('failureResult')}</h2><pre>{JSON.stringify(detail.onFailure, null, 2)}</pre></section>}
      {failure && <div role="status" data-testid="run-reload-error"><InlineCallout tone="destructive" title={t('loadFailed')} description="" actions={[]} labels={{ title: t('loadFailed'), description: '', upgrade: '', viewUsage: '' }} icon={null} dismissible={false} open={true} onDismiss={undefined} className="min-w-0" /></div>}
      {(connection === 'reconnecting' || connection === 'unavailable') && <div role="status" data-testid="run-stream-notice">
        <InlineCallout tone="warning" title={t(connection === 'reconnecting' ? 'reconnectingTitle' : 'unavailableTitle')} description={t(connection === 'reconnecting' ? 'reconnectingDescription' : 'unavailableDescription')} actions={[]}
          labels={{ title: t(connection === 'reconnecting' ? 'reconnectingTitle' : 'unavailableTitle'), description: t(connection === 'reconnecting' ? 'reconnectingDescription' : 'unavailableDescription'), upgrade: '', viewUsage: '' }} icon={null} dismissible={false} open={true} onDismiss={undefined} className="min-w-0" />
      </div>}
    </div>}>
    <div className="flex h-full min-w-0">
      {definition ? <RunCanvas definition={definition} nodeStatuses={nodeStatuses} selectedNodeId={selectedNodeId} onSelectNode={select} onEscape={escape} />
        : <div className="w-full p-6"><EmptyState icon={undefined} title={t('noDefinition')} description={t('noDefinitionDescription')} primaryAction={null} secondaryAction={null} titleAs="h2" bordered={false} className="min-w-0" /></div>}
    </div>
  </CanvasLayout>
}

function safeDecode(value: string) {
  try { return decodeURIComponent(value) } catch { return value }
}

export default function ConsoleFlowRunPage() {
  const { t, i18n: language } = useTranslation('pages.console-flow-run-page')
  const { flowId, executionId } = useParams()
  const { activeWorkspaceId } = useConsoleContext()
  return <I18nProvider locale={language.language}><LiveAnnouncer><ToastProvider timeout={5000} limit={3}>
    {!flowId || !executionId ? <section><h1 className="text-lg font-semibold">{t('title')}</h1><WorkspaceGate missingIds={true} /></section>
      : !activeWorkspaceId ? <section><h1 className="text-lg font-semibold">{t('title')}</h1><WorkspaceGate /></section>
        : <RunView key={`${activeWorkspaceId}:${flowId}:${executionId}`} workspaceId={activeWorkspaceId} flowId={flowId} executionId={safeDecode(executionId)} />}
    <LocalizedToaster />
  </ToastProvider></LiveAnnouncer></I18nProvider>
}
