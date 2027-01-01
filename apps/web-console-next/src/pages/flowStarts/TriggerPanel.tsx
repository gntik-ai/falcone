import { useEffect, useId, useRef, useState } from 'react'
import { Input, SimpleSelect, Select, SelectTrigger, SelectContent, SelectItem } from '@gntik-ai/ui'
import { DesignerButton as Button } from '../consoleFlowDesigner/controls'
import type { FlowDefinition } from '../consoleFlowDesigner/flows'
import { usePermissions } from '../../shell/permissions'
import { readPreset, editableTrigger, hasTriggerAliases, presetCron, type FlowTrigger } from './model'
import { getTopics, previewSchedule } from './api'
import { formatStartTime, useStartCopy } from './copy'

function ScheduleEditor({ nativeFlow, workspaceId, flowId, trigger, onChange, disabled, fieldErrors = [] }: { nativeFlow: boolean; workspaceId: string; flowId: string; trigger: FlowTrigger; onChange: (value: FlowTrigger) => void; disabled: boolean; fieldErrors?: { path?: string; message: string }[] }) {
  const { t, i18n } = useStartCopy()
  const parsed = readPreset(trigger.schedule ?? '')
  const [custom, setCustom] = useState(false)
  const { minutes, time, weekday } = parsed
  const preset = custom ? 'custom' : parsed.preset
  const [preview, setPreview] = useState<string[]>([]), [error, setError] = useState<{ field: string; message: string } | null>(null)
  const requestSequence = useRef(0)
  const fieldId = useId()
  const timezone = trigger.options?.timezone ?? 'UTC'
  const [timezoneText, setTimezoneText] = useState(timezone)
  const [minutesText, setMinutesText] = useState(String(minutes))
  useEffect(() => setTimezoneText(timezone), [timezone])
  useEffect(() => setMinutesText(String(minutes)), [minutes])
  const scheduleError = error?.field === 'schedule' ? error.message : fieldErrors.find(entry => entry.path?.endsWith('schedule'))?.message
  const timezoneError = error?.field === 'timezone' ? error.message : fieldErrors.find(entry => entry.path?.endsWith('timezone'))?.message
  useEffect(() => {
    setPreview([]); setError(null)
    const sequence = ++requestSequence.current
    const timer = setTimeout(() => {
      void previewSchedule(workspaceId, flowId, trigger.schedule ?? '', timezone).then(result => {
        if (sequence === requestSequence.current) setPreview(result.nextActionTimes.slice(0, 5))
      }).catch(cause => {
        if (sequence === requestSequence.current) setError({ field: (cause as { errors?: { path?: string }[] })?.errors?.[0]?.path === 'timezone' ? 'timezone' : 'schedule', message: t('fieldError') })
      })
    }, 300)
    return () => { clearTimeout(timer); requestSequence.current++ }
  }, [workspaceId, flowId, trigger.schedule, timezone, t])
  const choose = (choice: string, n = minutes, at = time, day = weekday) => { setCustom(choice === 'custom'); if (choice !== 'custom') onChange({ ...trigger, schedule: presetCron(choice, n, at, day) }) }
  async function loadPreview() {
    const sequence = ++requestSequence.current
    try { setError(null); const result = await previewSchedule(workspaceId, flowId, trigger.schedule ?? '', timezone); if (sequence === requestSequence.current) setPreview(result.nextActionTimes.slice(0, 5)) }
    catch (cause) { if (sequence !== requestSequence.current) return; const field = (cause as { errors?: { path?: string }[] })?.errors?.[0]?.path; setError({ field: field === 'timezone' ? 'timezone' : 'schedule', message: t('fieldError') }) }
  }
  return <div className="space-y-2">
    <label className="block">{t('preset')}<SimpleSelect disabled={disabled} clearable={false} value={preset} items={['custom', 'minutes', 'hourly', 'daily', 'weekdays', 'weekly'].map(value => ({ value, label: t(value) }))} onValueChange={value => choose(value ?? 'custom')} /></label>
    {preset === 'minutes' && <label className="block">{t('interval')}<Input disabled={disabled} type="number" min={1} max={59} value={minutesText} onChange={event => setMinutesText(event.target.value)} onBlur={() => { const n = Math.max(1, Math.min(59, Number(minutesText) || 1)); setMinutesText(String(n)); if (n !== minutes) choose(preset, n) }} /></label>}
    {['daily', 'weekdays', 'weekly'].includes(preset) && <label className="block">{t('time')}<Input disabled={disabled} type="time" value={time} onChange={event => { choose(preset, minutes, event.target.value) }} /></label>}
    {preset === 'weekly' && <label className="block">{t('weekday')}<SimpleSelect disabled={disabled} clearable={false} value={weekday} items={Array.from({ length: 7 }, (_, index) => ({ value: String(index), label: t(`days.${index}`) }))} onValueChange={value => { choose(preset, minutes, time, value ?? '1') }} /></label>}
    <label className="block">{t('schedule')}<Input disabled={disabled} value={trigger.schedule ?? ''} aria-invalid={Boolean(scheduleError)} aria-describedby={scheduleError ? `${fieldId}-schedule-error` : undefined} onChange={event => { setCustom(true); onChange({ ...trigger, schedule: event.target.value }) }} /></label>{scheduleError && <span id={`${fieldId}-schedule-error`} role="alert">{scheduleError}</span>}
    {nativeFlow ? <label className="block">{t('timezone')}<Input disabled={disabled} value={timezoneText} aria-invalid={Boolean(timezoneError)} aria-describedby={timezoneError ? `${fieldId}-timezone-error` : undefined} onChange={event => setTimezoneText(event.target.value)} onBlur={() => { const value = timezoneText.trim() || 'UTC'; setTimezoneText(value); if (value !== timezone) onChange({ ...trigger, options: { ...trigger.options, timezone: value } }) }} /></label> : <p>{t('temporalTimezone')}</p>}{timezoneError && <span id={`${fieldId}-timezone-error`} role="alert">{timezoneError}</span>}
    {!disabled && <Button variant="secondary" onClick={() => void loadPreview()}>{t('preview')}</Button>}
    {preview.length > 0 && <div role="status"><p>{t('next')}</p><ol>{preview.map(value => <li key={value}>{formatStartTime(value, i18n.language, timezone)}</li>)}</ol></div>}
  </div>
}
export type MatchDraft = { field: string; text: string }
export type StartDrafts = Record<number, { signature: string | undefined; matches: MatchDraft[] }>
export function currentStartDrafts(drafts: StartDrafts, definition: FlowDefinition | null): StartDrafts {
  const entries = Object.entries(drafts).filter(([index, draft]) => {
    const trigger = definition?.triggers?.[Number(index)]
    return trigger?.kind === 'platform-event' && draft.signature !== undefined && draft.signature === triggerSignature(trigger)
  })
  return entries.length === Object.keys(drafts).length ? drafts : Object.fromEntries(entries)
}
export function invalidStartDrafts(drafts: StartDrafts): boolean {
  return Object.values(drafts).some(({ matches }) => new Set(matches.map(row => row.field)).size !== matches.length || matches.some(row => { try { JSON.parse(row.text); return false } catch { return true } }))
}
function MatchEditor({ fieldError, valueError, row, disabled, onChange }: { fieldError?: string; valueError?: string; row: MatchDraft; disabled: boolean; onChange: (row: MatchDraft) => void }) {
  const { t } = useStartCopy()
  const errorId = useId()
  let invalid = false
  try { JSON.parse(row.text) } catch { invalid = true }
  return <div className="min-w-0 space-y-2"><label className="block">{t('field')}<Input disabled={disabled} aria-label={t('field')} value={row.field} aria-invalid={Boolean(fieldError)} aria-describedby={fieldError ? `${errorId}-field` : undefined} onChange={event => onChange({ ...row, field: event.target.value })} />{fieldError && <span id={`${errorId}-field`} role="alert">{fieldError}</span>}</label><label className="block">{t('value')}<Input disabled={disabled} aria-label={t('value')} value={row.text} aria-invalid={invalid || Boolean(valueError)} aria-describedby={invalid || valueError ? `${errorId}-value` : undefined} onChange={event => onChange({ ...row, text: event.target.value })} />{(invalid || valueError) && <span id={`${errorId}-value`} role="alert">{invalid ? t('jsonError') : valueError}</span>}</label></div>
}
function EventEditor({ matches, onMatches, fieldErrors = [], workspaceId, trigger, disabled, onChange }: { matches: MatchDraft[]; onMatches: (matches: MatchDraft[]) => void; fieldErrors?: { path?: string; message: string }[]; workspaceId: string; trigger: FlowTrigger; disabled: boolean; onChange: (value: FlowTrigger) => void }) {
  const { t } = useStartCopy()
  const [topics, setTopics] = useState<string[]>([]), [error, setError] = useState(false)
  useEffect(() => { let active = true; void getTopics(workspaceId).then(result => { if (active) setTopics(result.items.map(item => item.topicName ?? item.topic_name ?? item.name ?? '').filter(Boolean)) }).catch(() => { if (active) setError(true) }); return () => { active = false } }, [workspaceId])
  const topicError = fieldErrors.find(entry => /topic|eventType/.test(entry.path ?? ''))?.message
  const filterError = fieldErrors.find(entry => /filter/.test(entry.path ?? ''))?.message
  const errorId = useId()
  const topic = trigger.topic ?? trigger.eventType ?? ''
  const updateMatches = onMatches
  return <div className="space-y-2"><label className="block">{t('topic')}<Select disabled={disabled} value={topic} items={[...new Set([topic, ...topics])].filter(Boolean).map(value => ({ value, label: value }))} onValueChange={value => onChange({ ...trigger, ...(trigger.eventType !== undefined && trigger.topic === undefined ? { eventType: value ?? '' } : { topic: value ?? '' }) })}><SelectTrigger aria-label={t('topic')} aria-invalid={Boolean(topicError)} aria-describedby={topicError ? `${errorId}-topic` : undefined}>{topic || t('topic')}</SelectTrigger><SelectContent>{[...new Set([topic, ...topics])].filter(Boolean).map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent></Select>{topicError && <span id={`${errorId}-topic`} role="alert">{topicError}</span>}{error && <span role="alert">{t('error')}</span>}</label>{filterError && matches.length === 0 && <p role="alert">{filterError}</p>}
    {matches.map((row, index) => <div key={index}><MatchEditor fieldError={matches.filter(entry => entry.field === row.field).length > 1 ? t('duplicateField') : undefined} valueError={filterError} row={row} disabled={disabled} onChange={next => updateMatches(matches.map((entry, i) => i === index ? next : entry))} />{!disabled && <Button variant="ghost" onClick={() => updateMatches(matches.filter((_, i) => i !== index))}>{t('removeMatch')}</Button>}</div>)}
    {!disabled && matches.length < 5 && <Button variant="secondary" onClick={() => { let field = 'field'; while (matches.some(row => row.field === field)) field += '_'; updateMatches([...matches, { field, text: '""' }]) }}>{t('addMatch')}</Button>}
  </div>
}
// YAML parsing creates fresh objects; compare content to retain focus and local match rows.
function triggerSignature(trigger: FlowTrigger): string | undefined {
  try { return JSON.stringify(trigger, (_key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) : value) }
  catch { return undefined }
}
export function TriggerPanel({ nativeFlow = true, workspaceId, flowId, definition, yaml, onChange, drafts: controlledDrafts, onDraftsChange, errors = [] }: { drafts?: StartDrafts; onDraftsChange?: (drafts: StartDrafts) => void; nativeFlow?: boolean; workspaceId: string; flowId: string; definition: FlowDefinition; yaml?: string; onChange: (value: FlowDefinition) => void; errors?: { path?: string; nodeId?: string | null; code?: string; message: string }[] }) {
  const { t } = useStartCopy(), { can } = usePermissions()
  const canRun = can('flow.run')
  const [localDrafts, setLocalDrafts] = useState<StartDrafts>({})
  const drafts = controlledDrafts ?? localDrafts
  const setDrafts = onDraftsChange ?? setLocalDrafts
  const currentDrafts = currentStartDrafts(drafts, definition)
  useEffect(() => { if (currentDrafts !== drafts) setDrafts(currentDrafts) }, [drafts, currentDrafts, setDrafts])
  const invalid = invalidStartDrafts(currentDrafts)
  const aliases = yaml ? hasTriggerAliases(yaml) : false
  const triggers = Array.isArray(definition.triggers) ? definition.triggers : []
  let hookNumber = 1
  while (triggers.some(trigger => trigger.path === `hook-${hookNumber}`)) hookNumber++
  const mappedErrors = errors.map(error => {
    const option = error.message.match(/\b(catchupWindow|overlapPolicy|jitter|[a-zA-Z]+) must/)?.[1]
    const uneditedOption = option && !['schedule', 'timezone', 'topic', 'filter', 'path'].includes(option) ? option : undefined
    const pathField = error.path?.match(/(?:\/|\.)(schedule|timezone|topic|eventType|filter|path)(?:\/|\.|$)/)?.[1]
    const field = uneditedOption ?? (pathField === 'eventType' ? 'topic' : pathField) ?? (error.code === 'WEBHOOK_PATH_DUPLICATE' ? 'path' : error.code === 'INVALID_EVENT_TOPIC' ? 'topic' : error.code === 'INVALID_EVENT_FILTER' ? 'filter' : /time\s*zone/i.test(error.message) ? 'timezone' : 'schedule')
    const eventIndex = triggers.findIndex(trigger => trigger.kind === 'platform-event')
    let path = error.path ?? (error.nodeId ? `${error.nodeId}.${field}` : ['topic', 'filter'].includes(field) && eventIndex >= 0 ? `triggers[${eventIndex}].${field}` : undefined)
    if (path && /^(?:\/triggers\/\d+|triggers\[\d+\])$/.test(path)) path += `.${field}`
    return { ...error, path, message: uneditedOption ? t('optionError', { option: uneditedOption }) : error.code ? t(`${path?.endsWith('/topic') ? 'topic' : field}Error`) : error.message }
  })
  const errorsFor = (index: number) => mappedErrors.filter(error => error.path === `/triggers/${index}` || error.path?.startsWith(`/triggers/${index}/`) || error.path === `triggers[${index}]` || error.path?.startsWith(`triggers[${index}].`) || error.path?.startsWith(`triggers.${index}.`))
  const rows = useRef<{ trigger: FlowTrigger; key: number }[]>([])
  const nextKey = useRef(0)
  if (!canRun) return <section aria-label={t('title')}><h2>{t('title')}</h2><p>{t('readonly')}</p></section>
  const previous = [...rows.current]
  rows.current = triggers.map(trigger => {
    const index = previous.findIndex(row => row.trigger === trigger || triggerSignature(row.trigger) === triggerSignature(trigger))
    const key = index < 0 ? nextKey.current++ : previous.splice(index, 1)[0].key
    return { trigger, key }
  })
  const change = (index: number, value: FlowTrigger) => {
    if (drafts[index]) {
      const nextDrafts = { ...drafts }
      if (currentDrafts[index]) nextDrafts[index] = { ...drafts[index], signature: triggerSignature(value) }
      else delete nextDrafts[index]
      setDrafts(nextDrafts)
    }
    rows.current[index].trigger = value
    onChange({ ...definition, triggers: triggers.map((trigger, i) => i === index ? value : trigger) })
  }
  const remove = (index: number) => {
    setDrafts(Object.fromEntries(Object.entries(drafts).filter(([key]) => Number(key) !== index).map(([key, value]) => [Number(key) > index ? Number(key) - 1 : key, value])))
    rows.current.splice(index, 1)
    onChange({ ...definition, triggers: triggers.filter((_, i) => i !== index) })
  }
  return <section aria-label={t('title')} className="min-w-0 space-y-3 wrap-anywhere"><h2>{t('title')}</h2><p>{t('manual')}</p>{invalid && !controlledDrafts && <p role="alert">{t('invalidMatches')}</p>}
    {aliases ? <p>{t('unsupported', { name: t('aliases') })}</p> : triggers.map((trigger, index) => !editableTrigger(trigger) ? <p key={index}>{t('unsupported', { name: typeof trigger?.kind === 'string' ? trigger.kind : t('unknown') })}</p> : <fieldset key={rows.current[index].key} className="min-w-0 space-y-2 rounded border p-2"><legend>{t(trigger.kind)}</legend>
      {trigger.kind === 'cron' && <ScheduleEditor nativeFlow={nativeFlow} fieldErrors={errorsFor(index)} workspaceId={workspaceId} flowId={flowId} trigger={trigger} disabled={false} onChange={value => change(index, value)} />}
      {trigger.kind === 'platform-event' && <EventEditor matches={currentDrafts[index] ? currentDrafts[index].matches : Object.entries(trigger.filter ?? {}).map(([field, value]) => ({ field, text: JSON.stringify(value) }))} onMatches={matches => {
        let nextTrigger = trigger
        if (!invalidStartDrafts({ 0: { matches, signature: undefined } })) {
          nextTrigger = { ...trigger, filter: Object.fromEntries(matches.map(row => [row.field, JSON.parse(row.text)])) }
          change(index, nextTrigger)
        }
        setDrafts({ ...currentDrafts, [index]: { signature: triggerSignature(nextTrigger), matches } })
      }} fieldErrors={errorsFor(index)} workspaceId={workspaceId} trigger={trigger} disabled={false} onChange={value => change(index, value)} />}
      {trigger.kind === 'webhook' && <label className="block">{t('path')}<Input aria-label={t('path')} value={trigger.path ?? ''} aria-invalid={errorsFor(index).some(error => error.path?.endsWith('path'))} aria-describedby={errorsFor(index).some(error => error.path?.endsWith('path')) ? `${flowId}-${index}-path-error` : undefined} onChange={event => change(index, { ...trigger, path: event.target.value })} /><span>{t('publishFirst')}</span>{errorsFor(index).filter(error => error.path?.endsWith('path')).map((error, i) => <span key={i} id={`${flowId}-${index}-path-error`} role="alert">{error.message}</span>)}</label>}
      {errorsFor(index).filter(error => !/(?:\.|\/)(schedule|timezone|topic|eventType|filter|path)$/.test(error.path ?? '')).map((error, i) => <p role="alert" key={i}>{error.message}</p>)}
      <Button variant="ghost" onClick={() => remove(index)}>{t('remove')}</Button>
    </fieldset>)}
    {!aliases && <div className="flex flex-wrap gap-2">{['cron', 'webhook', 'platform-event'].map(kind => <Button key={kind} variant="secondary" onClick={() => onChange({ ...definition, triggers: [...triggers, { kind, ...(kind === 'cron' ? { schedule: '0 * * * *', ...(nativeFlow ? { options: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } } : {}) } : kind === 'webhook' ? { path: `hook-${hookNumber}` } : { topic: '' }) }] })}>{`${t('add')}: ${t(kind)}`}</Button>)}</div>}
  </section>
}
