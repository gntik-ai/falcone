// Run actions (ported from the legacy RunActionToolbar): continue, retry, cancel and decisions, each
// behind an alert-dialog and gated on the execution state.
//   Cancel and Retry require flow.run; Cancel is disabled on a terminal run and Retry is hidden on a non-terminal run.
//   Approve and Reject: rendered only while a node waits for approval.
import { formatStepId } from './formatStepId'
import type { JsonValue } from '@in-falcone/console-api/http'
import { createRequestId } from '@in-falcone/console-api/http'
import type { ExecutionNodeDetail } from './api'
import { useEffect, useId, useRef, useState } from 'react'
import { ApprovalFields } from '../flowApprovalForm/ApprovalFields'
import { readValues, type ApprovalField, type FieldErrors, type TypedValues, type ValueReason } from '../flowApprovalForm/values'
import { useTranslation } from 'react-i18next'
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Field, FieldLabel, Text, Textarea } from '@gntik-ai/ui'
import { RunButton as Button, focus } from './controls'
import { cancelExecution, isTerminalExecution, retryExecution, sendApprovalSignal } from './api'
import { useActionError, useNotify } from './notify'
import { usePermissions } from '../../shell/permissions'

export interface WaitingApprovalNode { nodeId: string; signalName: string; form?: ApprovalField[] }
type Pending = 'continue' | 'unknown' | 'cancel' | 'retry' | 'approve' | 'reject'
const MAX_COMMENT_CHARACTERS = 1000
const dialogs: Record<Pending, { destructive: boolean }> = { continue: { destructive: false }, unknown: { destructive: true }, cancel: { destructive: true }, retry: { destructive: false }, approve: { destructive: false }, reject: { destructive: true } }

export function Actions({ workspaceId, flowId, executionId, status, waitingApproval, replay, nodes = [], continuations = [], continuationPreview, onCancelled, onSignalSent, onRetried }: {
  workspaceId: string; flowId: string; executionId: string; status: string | null | undefined; waitingApproval: WaitingApprovalNode | null
  replay?: { input: JsonValue | null; version: number | string }
  nodes?: ExecutionNodeDetail[]; continuations?: string[]
  continuationPreview?: { kept: string[]; restarted: string[] }
  onCancelled: () => void; onSignalSent: () => void; onRetried: (executionId: string) => void
}) {
  const { t, i18n } = useTranslation('pages.console-flow-run-page')
  const canRun = usePermissions().can('flow.run')
  const notify = useNotify(), describe = useActionError()
  const [dialog, setDialog] = useState<Pending | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [comment, setComment] = useState('')
  const commentId = useId()
  // Typed values are kept per step until its decision is recorded, also after an error or a closed dialog.
  const [typed, setTyped] = useState<Record<string, TypedValues>>({})
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [refusals, setRefusals] = useState(0)
  const form = waitingApproval?.form
  useEffect(() => { setFieldErrors({}) }, [waitingApproval?.nodeId])
  // Put the focus on the first wrong field after each refusal.
  useEffect(() => {
    const first = Object.keys(fieldErrors).map(Number).sort((a, b) => a - b)[0]
    if (refusals && first !== undefined) document.getElementById(`${commentId}-value-${first}`)?.focus()
  }, [refusals]) // eslint-disable-line react-hooks/exhaustive-deps
  const refuseFields = (errors: FieldErrors) => { setFieldErrors(errors); setRefusals(count => count + 1) }
  const inFlight = useRef(false)
  const continuationKey = useRef<string | null>(null)
  const [unknownSteps, setUnknownSteps] = useState<string[]>([])
  const buttons = useRef<Partial<Record<Pending, HTMLButtonElement | null>>>({})
  const terminal = isTerminalExecution(status)

  async function confirm() {
    if (!dialog || inFlight.current) return
    inFlight.current = true; setPending(true); setError('')
    try {
      if (dialog === 'cancel') {
        await cancelExecution(workspaceId, flowId, executionId)
        notify(t('cancelledResult')); onCancelled()
      } else if (dialog === 'retry' || dialog === 'continue' || dialog === 'unknown') {
        const options = dialog === 'retry' ? undefined : { repeatUnknown: dialog === 'unknown', key: continuationKey.current ?? (continuationKey.current = createRequestId('continue')) }
        const result = await retryExecution(workspaceId, flowId, executionId, options)
        notify(t('retriedResult', { id: result.executionId })); onRetried(result.executionId)
      } else if (waitingApproval) {
        const approved = dialog === 'approve'
        // Rejecting needs no values.
        let values: Record<string, string | number | boolean> | undefined
        if (approved && form) {
          const read = readValues(form, typed[waitingApproval.nodeId] ?? {}, i18n.language)
          if (Object.keys(read.errors).length) { refuseFields(read.errors); return }
          setFieldErrors({})
          values = read.values
        }
        await sendApprovalSignal(workspaceId, flowId, executionId, waitingApproval.signalName, { approved, nodeId: waitingApproval.nodeId, comment: comment.trim() || undefined, ...(values ? { values } : {}) })
        setTyped(current => { const next = { ...current }; delete next[waitingApproval.nodeId]; return next })
        notify(t(approved ? 'approvedResult' : 'rejectedResult', { node: waitingApproval.nodeId })); onSignalSent()
      }
      setDialog(null)
      continuationKey.current = null; setUnknownSteps([])
    } catch (cause) {
      const refusal = cause as { code?: string; stepIds?: string[]; status?: number; field?: string; reason?: ValueReason }
      if (dialog === 'approve' && refusal.code === 'APPROVAL_VALUES_INVALID') {
        const index = form?.findIndex(entry => entry.name === refusal.field) ?? -1
        if (index >= 0 && refusal.reason) { refuseFields({ [index]: refusal.reason }); return }
        // The refusal names no field of this form: read the step again.
        onSignalSent()
      }
      if (dialog === 'continue' && refusal.code === 'RUN_OUTCOME_UNKNOWN' && Array.isArray(refusal.stepIds)) {
        setUnknownSteps(refusal.stepIds); continuationKey.current = createRequestId('continue'); setDialog('unknown'); return
      }
      // Admission/auth refusals cannot prove an earlier unanswered engine call did not start a run.
      const definitive = refusal.status && refusal.status < 500 && ![401, 403, 429].includes(refusal.status) && refusal.code !== 'IDEMPOTENCY_KEY_IN_PROGRESS'
      if (definitive) { continuationKey.current = null; setUnknownSteps([]) }
      // The view and its statuses stay as they are; the dialog closes so the message is visible.
      const message = describe(cause)
      setError(message); notify(message, true)
      if (definitive || (dialog !== 'continue' && dialog !== 'unknown')) setDialog(null)
      // Refresh the decision and eligibility after a refusal or a temporary service failure.
      if ((dialog === 'approve' || dialog === 'reject') && [403, 409, 503].includes((cause as { status?: number })?.status ?? 0)) onSignalSent()
    } finally { setPending(false); inFlight.current = false }
  }
  const node = waitingApproval?.nodeId ?? ''
  const trigger = (key: Pending, variant: 'primary' | 'secondary' | 'destructive', disabled: boolean) =>
    <Button ref={(element) => { buttons.current[key] = element }} variant={variant} disabled={disabled} onClick={() => { setComment(''); setFieldErrors({}); setDialog(key === 'continue' && unknownSteps.length ? 'unknown' : key) }} data-testid={`run-${key}-button`}>{t(`actions.${key}`)}</Button>
  return <div role="group" aria-label={t('actionsLabel')} className="flex min-w-0 flex-wrap items-center gap-2" data-testid="run-action-toolbar">
    {canRun && status === 'Failed' && trigger('continue', 'primary', pending)}
    {canRun && terminal && trigger('retry', 'secondary', false)}
    {canRun && trigger('cancel', 'secondary', terminal)}
    {waitingApproval && <>{trigger('approve', 'primary', false)}{trigger('reject', 'destructive', false)}</>}
    {error && <Text variant="supporting" tone="destructive" role="alert" data-testid="run-action-error">{error}</Text>}
    {(Object.keys(dialogs) as Pending[]).map((key) => <AlertDialog key={key} open={dialog === key} onOpenChange={(open) => { if (!pending) setDialog(open ? key : null) }}>
      <AlertDialogContent size="sm" container={undefined} finalFocus={{ current: buttons.current[key === 'unknown' ? 'continue' : key] ?? null }} className="min-w-0 wrap-anywhere" data-testid="confirm-action-dialog">
        <AlertDialogHeader tone={dialogs[key].destructive ? 'destructive' : 'info'} icon={null}>
          <AlertDialogTitle>{t(`dialog.${key}.title`)}</AlertDialogTitle>
          <AlertDialogDescription>{t(key === 'retry' && !replay ? 'dialog.retry.unknownInputDescription' : `dialog.${key}.description`, { node })}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && (key === 'continue' || key === 'unknown') && <p role="alert">{error}</p>}
        {key === 'continue' && <div className="space-y-2">
          <p>{t('continuationPreview')}</p>
          <p>{t('keptSteps', { steps: (continuationPreview?.kept ?? nodes.filter(node => node.status === 'completed' || node.handledNext).map(node => node.nodeId)).map(id => formatStepId(id, t)).join(', ') || t('none') })}</p>
          <p>{t('restartSteps', { steps: (continuationPreview?.restarted ?? nodes.filter(node => node.status !== 'completed' && !node.handledNext).map(node => node.nodeId)).map(id => formatStepId(id, t)).join(', ') || t('none') })}</p>
          {continuations.length > 0 && <p>{t('existingContinuations', { runs: continuations.join(', ') })}</p>}
        </div>}
        {key === 'unknown' && <p>{t('unknownSteps', { steps: unknownSteps.map(id => formatStepId(id, t)).join(', ') })}</p>}
        {key === 'approve' && form && waitingApproval && <div className="mt-4 max-h-[50vh] min-w-0 overflow-y-auto p-1" data-testid="approval-form">
          <ApprovalFields idBase={`${commentId}-value`} form={form} typed={typed[node] ?? {}} errors={fieldErrors} disabled={pending}
            onChange={(index, value) => {
              setTyped(current => ({ ...current, [node]: { ...current[node], [index]: value } }))
              setFieldErrors(current => { const next = { ...current }; delete next[index]; return next })
            }} />
        </div>}
        {(key === 'approve' || key === 'reject') && <Field invalid={false} disabled={pending} className="mt-4 min-w-0 space-y-1">
          <FieldLabel htmlFor={`${commentId}-${key}`}>{t('commentLabel')}</FieldLabel>
          <Textarea id={`${commentId}-${key}`} value={comment} maxLength={MAX_COMMENT_CHARACTERS} disabled={pending} onChange={(event) => setComment(event.target.value)} className={`w-full min-w-0 ${focus}`} data-testid="decision-comment" />
        </Field>}
        <AlertDialogFooter>
          <Button variant="secondary" disabled={pending} data-testid="confirm-action-cancel" onClick={() => setDialog(null)}>{t(`dialog.${key}.dismiss`)}</Button>
          <Button variant={dialogs[key].destructive ? 'destructive' : 'primary'} disabled={pending} data-testid="confirm-action-confirm" onClick={() => void confirm()}>{pending ? t('working') : t(`dialog.${key}.confirm`)}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>)}
  </div>
}
