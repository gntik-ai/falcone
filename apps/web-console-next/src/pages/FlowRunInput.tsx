import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input, Textarea } from '@gntik-ai/ui'
import { readConsoleShellSession, requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { JsonValue, ApiError } from '@in-falcone/console-api/http'
import i18n from '../i18n'
import en from '../locales/en/flow-run-input.json'
import es from '../locales/es/flow-run-input.json'

i18n.addResourceBundle('en', 'flow-run-input', en)
i18n.addResourceBundle('es', 'flow-run-input', es)
type Descriptor = { type: string; required?: boolean; default?: JsonValue; description?: string; enum?: JsonValue[] }
type Inputs = Record<string, Descriptor>
type Values = Record<string, JsonValue>
const object = (value: unknown): value is Values => value !== null && typeof value === 'object' && !Array.isArray(value)
const focus = 'w-full min-w-0 rounded border bg-background text-foreground p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'

export function useFlowRunInput(workspaceId: string, flowId: string, version: number | null | undefined, open: boolean) {
  const { t } = useTranslation('flow-run-input')
  const [inputs, setInputs] = useState<Inputs | null>(null)
  const [loadedKey, setLoadedKey] = useState('')
  const [values, setValues] = useState<Values>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({})
  const [jsonMode, setJsonMode] = useState(false)
  const [json, setJson] = useState('{}')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [loadError, setLoadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [focusRequest, setFocusRequest] = useState(0)
  const request = useRef<{ key: string; promise: Promise<{ definition?: { inputs?: Inputs } }> } | null>(null)
  const userId = readConsoleShellSession()?.principal?.userId
  const key = `falcone:run-input:${encodeURIComponent(userId ?? '')}:${encodeURIComponent(workspaceId)}:${encodeURIComponent(flowId)}:${version}`
  useEffect(() => {
    if (!open || version == null) return
    let active = true
    const requestKey = `${key}:${attempt}`
    if (request.current?.key !== requestKey) request.current = { key: requestKey, promise: requestConsoleSessionJson(`/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows/${encodeURIComponent(flowId)}/versions/${version}`, {}) }
    setLoadError(false)
    void request.current.promise.then((record) => {
      if (!active) return
      const declared = record.definition?.inputs ?? {}
      const defaults = Object.fromEntries(Object.entries(declared).filter(([, spec]) => spec.default !== undefined).map(([name, spec]) => [name, spec.default!]))
      let saved: Values | undefined
      try { const parsed: unknown = JSON.parse((userId ? sessionStorage.getItem(key) : null) ?? 'null'); if (object(parsed)) saved = parsed } catch { /* Storage may be disabled. */ }
      const next = saved ?? defaults
      setDrafts({}); setDraftErrors({}); setLoadedKey(key); setInputs(declared); setValues(next); setJson(JSON.stringify(next, null, 2)); setErrors({})
    }).catch(() => { if (active) { setInputs(null); setLoadError(true) } })
    return () => { active = false }
  }, [open, version, workspaceId, flowId, key, userId, attempt])
  const persist = (next: Values) => { try { if (userId) sessionStorage.setItem(key, JSON.stringify(next)) } catch { /* Storage may be disabled. */ } }
  function update(name: string, value: JsonValue | undefined) {
    const next = { ...values }
    if (value === undefined) delete next[name]; else Object.defineProperty(next, name, { value, enumerable: true, configurable: true, writable: true })
    setValues(next); setJson(JSON.stringify(next, null, 2)); setErrors({}); persist(next)
  }
  function edit(name: string, text: string, jsonField: boolean) {
    setDrafts((previous) => ({ ...previous, [name]: text }))
    let value: JsonValue | undefined
    try {
      value = text === '' ? undefined : jsonField ? JSON.parse(text) : Number(text)
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error()
    } catch {
      setDraftErrors((previous) => ({ ...previous, [name]: t(jsonField ? 'invalidJson' : 'invalidField') }))
      setErrors({})
      return
    }
    setDraftErrors((previous) => { const next = { ...previous }; delete next[name]; return next })
    update(name, value)
  }
  function validate(): { input?: Values } | null {
    if (!inputs || loadedKey !== key || loadError) return null
    if (!Object.keys(inputs).length) return {}
    setFocusRequest((value) => value + 1)
    if (!jsonMode && Object.keys(draftErrors).length) { setErrors({}); return null }
    let next = values
    if (jsonMode) {
      try { const parsed: unknown = JSON.parse(json); if (!object(parsed)) throw new Error(); next = parsed } catch { setErrors({ _json: t('invalidJson') }); return null }
    }
    const invalid: Record<string, string> = Object.create(null)
    for (const [name, spec] of Object.entries(inputs)) {
      const value = Object.hasOwn(next, name) ? next[name] : undefined
      if (value === undefined) { if (spec.required && spec.default === undefined) invalid[name] = t('required'); continue }
      const valid = spec.type === 'array' ? Array.isArray(value) : spec.type === 'object' ? object(value) : spec.type === 'integer' ? typeof value === 'number' && Number.isInteger(value) : typeof value === spec.type
      if (!valid || (spec.enum && !spec.enum.some((choice) => JSON.stringify(choice) === JSON.stringify(value)))) invalid[name] = t('invalidField')
    }
    setErrors(invalid)
    if (Object.keys(invalid).length) return null
    setValues(next); persist(next)
    return { input: next }
  }
  function reject(cause: unknown) {
    const error = (cause ?? {}) as Partial<ApiError>
    if (error.status !== 422 || error.code !== 'INVALID_INPUT') return false
    const field = /^Invalid run input: (.+)$/.exec(error.reason ?? error.message ?? '')?.[1]
    setFocusRequest((value) => value + 1)
    const declared = field && inputs && Object.hasOwn(inputs, field)
    setErrors({ [declared ? field : '_json']: t(declared ? 'invalidField' : 'invalidInput') })
    return true
  }
  return { inputs: loadedKey === key ? inputs : null, values, drafts, json, jsonMode, focusRequest, errors: { ...errors, ...draftErrors }, loadError, ready: inputs !== null && loadedKey === key && !loadError, validate, reject, update, edit,
    retry: () => { setInputs(null); setAttempt((value) => value + 1) },
    changeJson: (text: string) => { setJson(text); setErrors({}); try { const parsed: unknown = JSON.parse(text); if (object(parsed)) persist(parsed) } catch { /* Keep incomplete JSON in the editor. */ } },
    toggle: () => { if (!jsonMode && Object.keys(draftErrors).length) return; if (jsonMode) { try { const parsed: unknown = JSON.parse(json); if (!object(parsed)) throw new Error(); setValues(parsed); setDrafts({}); setDraftErrors({}) } catch { setErrors({ _json: t('invalidJson') }); return } } setJsonMode(!jsonMode) }
  }
}

export function FlowRunInput({ state, pending }: { state: ReturnType<typeof useFlowRunInput>; pending: boolean }) {
  const { t } = useTranslation('flow-run-input')
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (Object.keys(state.errors).length) root.current?.querySelector<HTMLElement>('[data-input-error], [aria-invalid="true"]')?.focus()
    // Focus changes belong to submission and server rejection, never ordinary edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.focusRequest])
  if (state.loadError) return <div role="alert">{t('loadError')} <button type="button" className={focus} onClick={state.retry}>{t('retry')}</button></div>
  if (!state.inputs) return <p role="status">{t('loading')}</p>
  const hasInputs = Object.keys(state.inputs).length > 0
  if (!hasInputs && !state.errors._json) return null
  return <div ref={root} className="space-y-3 max-h-[60vh] overflow-y-auto p-1">
    {hasInputs && <label className="flex gap-2"><input type="checkbox" role="switch" checked={state.jsonMode} disabled={pending} onChange={state.toggle} />{t('jsonMode')}</label>}
    {state.errors._json && <p role="alert" tabIndex={-1} data-input-error className="rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring" id={`${id}-error`}>{state.errors._json}</p>}
    {state.jsonMode && hasInputs ? <><label htmlFor={`${id}-json`}>{t('allInput')}</label><Textarea id={`${id}-json`} value={state.json} disabled={pending} onChange={(event) => state.changeJson(event.target.value)} invalid={Object.keys(state.errors).length > 0} aria-describedby={state.errors._json ? `${id}-error` : undefined} />
      {Object.entries(state.errors).filter(([name]) => name !== '_json').map(([name, message]) => <p role="alert" key={name}>{t('fieldError', { name, message })}</p>)}</>
      : Object.entries(state.inputs).map(([name, spec], index) => {
        const fieldId = `${id}-${index}`, error = Object.hasOwn(state.errors, name) ? state.errors[name] : undefined, value = Object.hasOwn(state.values, name) ? state.values[name] : undefined
        const props = { id: fieldId, disabled: pending, 'aria-invalid': Boolean(error), 'aria-required': Boolean(spec.required), 'aria-describedby': `${fieldId}-help${error ? ` ${fieldId}-error` : ''}`, className: focus }
        return <div key={name} className="space-y-1"><label htmlFor={fieldId}>{name}{spec.required && <span aria-hidden="true">{t('requiredMark')}</span>}</label>
          {spec.enum || spec.type === 'boolean' ? <select {...props} value={value === undefined ? '' : JSON.stringify(value)} onChange={(event) => state.update(name, event.target.value === '' ? undefined : JSON.parse(event.target.value))}>
            <option value="">{t('unset')}</option>{(spec.enum ?? [true, false]).map((choice) => <option key={JSON.stringify(choice)} value={JSON.stringify(choice)}>{typeof choice === 'boolean' ? t(choice ? 'yes' : 'no') : String(choice)}</option>)}</select>
            : ['object', 'array'].includes(spec.type) ? <Textarea {...props} value={Object.hasOwn(state.drafts, name) ? state.drafts[name] : value === undefined ? '' : JSON.stringify(value, null, 2)} invalid={Boolean(error)} onChange={(event) => state.edit(name, event.target.value, true)} />
              : <Input {...props} type={['number', 'integer'].includes(spec.type) ? 'number' : 'text'} step={spec.type === 'integer' ? 1 : 'any'} value={Object.hasOwn(state.drafts, name) ? state.drafts[name] : value === undefined ? '' : String(value)} onChange={(event) => ['number', 'integer'].includes(spec.type) ? state.edit(name, event.target.value, false) : state.update(name, event.target.value === '' ? undefined : event.target.value)} />}
          <p id={`${fieldId}-help`}>{spec.description}</p>{error && <p role="alert" id={`${fieldId}-error`}>{error}</p>}</div>
      })}
  </div>
}
