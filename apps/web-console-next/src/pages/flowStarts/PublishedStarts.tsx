import { useEffect, useRef, useState } from 'react'
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, Link } from '@gntik-ai/ui'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import { usePermissions } from '../../shell/permissions'
import { DesignerButton as Button } from '../consoleFlowDesigner/controls'
import { changeHook, flowBase, getHooks, getSchedule, setSchedulePaused, type HookState, type PublishedHook, type ScheduleState, type StartRow } from './api'
import { normalizeRunStatus } from './model'
import { formatStartTime, useStartCopy } from './copy'

function LastRun({ workspaceId, flowId, executionId, known = true, compact = false }: { workspaceId: string; flowId: string; executionId?: string | null; known?: boolean; compact?: boolean }) {
  const { t } = useStartCopy()
  const [loading, setLoading] = useState(Boolean(executionId))
  const [status, setStatus] = useState('unknown'), [error, setError] = useState(false)
  useEffect(() => { let active = true; setError(false); setStatus('unknown'); setLoading(Boolean(executionId)); if (executionId) void requestConsoleSessionJson<{ status?: string }>(`${flowBase(workspaceId, flowId)}/executions/${encodeURIComponent(executionId)}`).then(result => { if (active) setStatus(normalizeRunStatus(result.status)) }).catch(() => { if (active) { setStatus('unknown'); setError(true) } }).finally(() => { if (active) setLoading(false) }); return () => { active = false } }, [workspaceId, flowId, executionId])
  const Container = compact ? 'span' : 'div'
  const Paragraph = compact ? 'span' : 'p'
  return <Container className={compact ? "before:content-['·_']" : undefined}><Paragraph>{`${t('last')}: `}{executionId ? <Link href={`/console/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(executionId)}`} tone="primary" underline="always" external={false} externalLabel="" title={executionId}>{compact ? t(loading ? 'loading' : `status.${status}`) : `${executionId} · ${t(`status.${status}`)}`}</Link> : t(known ? 'noLast' : 'status.unknown')}</Paragraph>{error && <p role="alert">{t('lastError')}</p>}</Container>
}
function SignatureExample({ address }: { address: string }) {
  const { t } = useStartCopy()
  // The example takes the secret from the operator's environment and never embeds a disclosed key.
  const example = `body='{}'\ndelivery=$(openssl rand -hex 16)\ntimestamp=$(date +%s)\nsignature=$(printf '%s.%s.%s' "$timestamp" "$delivery" "$body" | openssl dgst -sha256 -hmac "$FLOW_HOOK_SECRET" -hex | awk '{print $NF}')\ncurl '${address}' -H 'Content-Type: application/json' \\\n  -H "X-Falcone-Timestamp: $timestamp" \\\n  -H "X-Falcone-Delivery: $delivery" \\\n  -H "X-Falcone-Signature-V2: $signature" --data-raw "$body"`
  return <details><summary>{t('example')}</summary><p>{t('signatureV2')}</p><pre className="max-w-full whitespace-pre-wrap break-all text-xs">{example}</pre></details>
}
function HookRow({ workspaceId, flowId, hook, disclosed, canRun, onChanged }: { workspaceId: string; flowId: string; hook: HookState; disclosed?: PublishedHook; canRun: boolean; onChanged: () => void }) {
  const { t } = useStartCopy()
  const [secret, setSecret] = useState(disclosed?.secret), [confirm, setConfirm] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [copied, setCopied] = useState(false)
  const rotating = useRef<HTMLButtonElement>(null)
  const [lastDisclosedSecret, setLastDisclosedSecret] = useState(disclosed?.secret)
  if (lastDisclosedSecret !== disclosed?.secret) {
    setLastDisclosedSecret(disclosed?.secret)
    setSecret(disclosed?.secret)
  }
  const address = new URL(hook.address, window.location.origin).href
  async function act(action: string) {
    if (busy) return; setBusy(true); setError('')
    try { const result = await changeHook(workspaceId, flowId, hook.hookId, action); if (result.secret) setSecret(result.secret); setConfirm(false); onChanged() }
    catch { setError(t(action === 'rotate-secret' ? 'secretError' : action === 'pause' ? 'pauseError' : 'resumeError')) } finally { setBusy(false) }
  }
  return <li className="min-w-0 space-y-2 rounded border p-2"><p>{`${t('webhook')} · ${hook.triggerId} · ${t(hook.paused ? 'paused' : 'active')}`}</p><p className="break-all">{address}</p>
    <LastRun workspaceId={workspaceId} flowId={flowId} executionId={hook.lastExecutionId} />
    {canRun && <div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={busy} onClick={() => void act(hook.paused ? 'resume' : 'pause')}>{t(hook.paused ? 'resume' : 'pause')}</Button><Button variant="secondary" onClick={() => { void navigator.clipboard.writeText(address).then(() => setCopied(true)).catch(() => setError(t('copyFailed'))) }}>{t('copy')}</Button><Button ref={rotating} variant="secondary" disabled={busy} onClick={() => setConfirm(true)}>{t('newSecret')}</Button></div>}
    {copied && <p role="status">{t('copied')}</p>}
    {canRun && secret && <div role="status"><p>{t('secretOnce')}</p><code className="break-all">{secret}</code><Button variant="ghost" onClick={() => setSecret(undefined)}>{t('dismiss')}</Button></div>}
    <SignatureExample address={address} />
    {error && <p role="alert">{error}</p>}
    <AlertDialog open={confirm} onOpenChange={value => { if (!busy) setConfirm(value) }}><AlertDialogContent size="sm" finalFocus={rotating}><AlertDialogHeader><AlertDialogTitle>{t('newSecret')}</AlertDialogTitle><AlertDialogDescription>{t('confirmSecret')}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><Button variant="secondary" disabled={busy} onClick={() => setConfirm(false)}>{t('cancel')}</Button><Button disabled={busy} onClick={() => void act('rotate-secret')}>{t('confirm')}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </li>
}
export function PublishedStarts({ workspaceId, flowId, publishedVersion, publishedHooks = [], refreshKey = 0, title, compact = false, publishedTriggerKinds = [] }: { workspaceId: string; flowId: string; publishedVersion?: number | null; publishedHooks?: PublishedHook[]; refreshKey?: number; title?: string; compact?: boolean; publishedTriggerKinds?: string[] }) {
  const { t, i18n } = useStartCopy(), { can } = usePermissions()
  const canRun = can('flow.run')
  const [dismissedHooks, setDismissedHooks] = useState<PublishedHook[]>([])
  const settingsRequest = useRef<{ key: string; promise: Promise<PromiseSettledResult<ScheduleState | null | { items: HookState[] }>[]> } | null>(null)
  const [schedule, setSchedule] = useState<ScheduleState | null>(null), [hooks, setHooks] = useState<HookState[]>([]), [error, setError] = useState(''), [attempt, setAttempt] = useState(0), [busy, setBusy] = useState(false)
  const needsSchedule = !compact || publishedTriggerKinds.some(kind => kind === 'cron' || kind === 'platform-event')
  const needsHooks = !compact || publishedTriggerKinds.includes('webhook')
  const [loadedKey, setLoadedKey] = useState('')
  const loadKey = JSON.stringify([workspaceId, flowId, publishedVersion, refreshKey, attempt, needsSchedule, needsHooks])
  const loading = publishedVersion != null && (needsSchedule || needsHooks) && loadedKey !== loadKey
  useEffect(() => { setSchedule(null); setHooks([]) }, [workspaceId, flowId])
  useEffect(() => {
    if (publishedVersion == null) return
    let active = true
    setError('')
    const key = loadKey
    if (settingsRequest.current?.key !== key) settingsRequest.current = { key, promise: Promise.allSettled([needsSchedule ? getSchedule(workspaceId, flowId) : Promise.resolve(null), needsHooks ? getHooks(workspaceId, flowId) : Promise.resolve({ items: [] })]) }
    void settingsRequest.current.promise.then(([scheduleResult, hookResult]) => {
      if (!active) return
      setLoadedKey(key)
      if (scheduleResult.status === 'fulfilled') setSchedule(scheduleResult.value as ScheduleState)
      else if (compact || (scheduleResult.reason as { status?: number })?.status !== 404) setError(t('error'))
      else setSchedule(null)
      if (hookResult.status === 'fulfilled') setHooks((hookResult.value as { items: HookState[] }).items)
      else setError(t('error'))
    })
    return () => { active = false }
  }, [workspaceId, flowId, publishedVersion, refreshKey, attempt, t, loadKey, needsSchedule, needsHooks])
  async function pause(paused: boolean) {
    if (busy) return; setBusy(true); setError('')
    try { await setSchedulePaused(workspaceId, flowId, paused); setAttempt(value => value + 1) }
    catch { setError(t(paused ? 'pauseError' : 'resumeError')) } finally { setBusy(false) }
  }
  if (publishedVersion == null) return null
  const starts: StartRow[] = schedule?.starts ?? schedule?.cron.map((cron, index) => ({ triggerId: `${flowId}:cron:${index}`, kind: 'cron', schedule: cron, paused: schedule.paused, nextActionTimes: schedule.cron.length === 1 ? schedule.nextActionTimes : [] })) ?? []
  if (compact) return <section aria-label={title ?? t('title')} className="w-full max-w-56 whitespace-normal break-words text-sm">
    {loading && <p role="status">{t('loading')}</p>}
    {!loading && !error && !needsSchedule && !needsHooks && <p>{t('manualSummary')}</p>}
    <ul>{starts.map(start => <li key={start.triggerId}>
      <span>{`${t(start.kind)} · ${start.topic ?? start.schedule} · ${t(start.paused ? 'paused' : 'active')}`}</span>
      {start.kind !== 'platform-event' && <span>{` · ${t('nextRun')}: ${start.paused || !start.nextActionTimes?.[0] ? t('noNext') : formatStartTime(start.nextActionTimes[0], i18n.language, start.timezone)}`}</span>}
      <LastRun compact workspaceId={workspaceId} flowId={flowId} known={start.lastRunKnown} executionId={start.lastExecutionId} />
    </li>)}{hooks.map(hook => <li key={hook.hookId}>
      <span>{`${t('webhook')} · ${t(hook.paused ? 'paused' : 'active')}`}</span>
      <LastRun compact workspaceId={workspaceId} flowId={flowId} executionId={hook.lastExecutionId} />
    </li>)}</ul>
    {canRun && starts.length > 0 && <Button aria-label={`${t(schedule?.paused ? 'resume' : 'pause')}: ${t('allStarts')}`} variant="secondary" disabled={busy} onClick={() => void pause(!schedule?.paused)}>{t(schedule?.paused ? 'resume' : 'pause')}</Button>}
    {error && <div><p role="alert">{error}</p><Button variant="secondary" onClick={() => setAttempt(value => value + 1)}>{t('retry')}</Button></div>}
  </section>
  return <section aria-label={title ?? t('title')} className="min-w-0 space-y-2 wrap-anywhere"><h2>{title ?? t('title')}</h2><p>{t('manual')}</p>{!canRun && <p>{t('readonly')}</p>}
    {starts.length > 0 && <p>{t('allStarts')}</p>}<ul className="min-w-0 space-y-2">{starts.map(start => <li key={start.triggerId} className="min-w-0 space-y-2 rounded border p-2"><p>{`${t(start.kind)} · ${start.topic ?? start.schedule} · ${t(start.paused ? 'paused' : 'active')}`}</p>
      <p>{start.kind === 'platform-event' ? t('waiting', { topic: start.topic }) : `${t('nextRun')}: ${start.paused ? t('noNext') : (start.nextActionTimes?.[0] ? formatStartTime(start.nextActionTimes[0], i18n.language, start.timezone) : t('noNext'))}`}</p>
      <LastRun workspaceId={workspaceId} flowId={flowId} known={start.lastRunKnown} executionId={start.lastExecutionId} />
      {canRun && <Button aria-label={`${t(start.paused ? 'resume' : 'pause')}: ${t('allStarts')}`} variant="secondary" disabled={busy} onClick={() => void pause(!start.paused)}>{t(start.paused ? 'resume' : 'pause')}</Button>}
    </li>)}{hooks.map(hook => <HookRow key={`${workspaceId}:${flowId}:${hook.hookId}`} workspaceId={workspaceId} flowId={flowId} hook={hook} disclosed={publishedHooks.find(value => value.triggerId === hook.triggerId && !dismissedHooks.includes(value))} canRun={canRun} onChanged={() => setAttempt(value => value + 1)} />)}</ul>
    {canRun && publishedHooks.filter(disclosed => !dismissedHooks.includes(disclosed) && !hooks.some(hook => hook.triggerId === disclosed.triggerId)).map(disclosed => <div key={disclosed.triggerId}><p className="break-all">{disclosed.address}</p><p>{t('secretOnce')}</p><code className="break-all">{disclosed.secret}</code><Button variant="ghost" onClick={() => setDismissedHooks(values => [...values, disclosed])}>{t('dismiss')}</Button><SignatureExample address={disclosed.address} /></div>)}
    {error && <div><p role="alert">{error}</p><Button variant="secondary" onClick={() => setAttempt(value => value + 1)}>{t('retry')}</Button></div>}
  </section>
}
