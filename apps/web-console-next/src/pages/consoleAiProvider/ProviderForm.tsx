import { useId, useRef, useState, type FormEvent } from 'react'
import { Alert, Button, Field, FieldLabel, Input, Link, SimpleSelect, Text, Textarea } from '@gntik-ai/ui'
import { createConnection, isHttpsUrl, parseModels, PROVIDER_TYPES, replaceConnection, saveProvider, type Connection, type Provider } from './api'
import { useCopy } from './copy'
import { errorKey, failureOf, type Failure } from './failure'

export const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
const MAX_MODELS = 256
const ENDPOINT_SUFFIXES: Record<string, string> = {
  openai: '/chat/completions',
  'openai-compatible': '/chat/completions',
  'openai-responses': '/v1/responses',
  anthropic: '/v1/messages',
  gemini: '/models',
}

function hasEndpointSuffix(endpoint: string, suffix: string) {
  try { return new URL(endpoint.trim()).pathname.endsWith(suffix) } catch { return false }
}

interface Draft { providerType: string; endpoint: string; secret: string; models: string; defaultModel: string; connectionId: string; name: string }
type FieldName = keyof Draft
type Errors = Partial<Record<FieldName, string>>
const toDraft = (provider: Provider | Connection | null): Draft => ({
  connectionId: '',
  name: (provider && 'displayName' in provider ? provider.displayName : '') ?? '',
  providerType: provider?.providerType ?? '',
  endpoint: provider?.endpoint ?? '',
  secret: provider?.secretRef?.workspaceSecret ?? '',
  models: (provider?.allowedModels ?? []).join('\n'),
  defaultModel: provider?.defaultModel ?? '',
})

// `default` saves the workspace's default provider; `edit` and `add` act on one named connection.
export type FormMode = 'default' | 'edit' | 'add'

export function ProviderForm({ workspaceId, mode, provider, secrets, onSaved }: {
  workspaceId: string; mode: FormMode; provider: Provider | Connection | null; secrets: string[]; onSaved: () => void
}) {
  const { t } = useCopy()
  const id = useId()
  const [saved, setSaved] = useState(provider)
  const [draft, setDraft] = useState(() => toDraft(provider))
  const [errors, setErrors] = useState<Errors>({})
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [done, setDone] = useState(false)
  const sending = useRef(false)
  const form = useRef<HTMLFormElement>(null)

  const models = parseModels(draft.models)
  const endpointSuffix = ENDPOINT_SUFFIXES[draft.providerType]
  const endpointHint = Boolean(endpointSuffix && draft.endpoint.trim() && !hasEndpointSuffix(draft.endpoint, endpointSuffix))
  // A stored value this list does not offer stays selectable, so opening the page never changes it.
  const types: string[] = [...PROVIDER_TYPES]
  if (draft.providerType && !types.includes(draft.providerType)) types.push(draft.providerType)
  const secretItems = draft.secret && !secrets.includes(draft.secret)
    ? [{ value: draft.secret, label: t('secretMissing', { name: draft.secret }) }, ...secrets.map((name) => ({ value: name, label: name }))]
    : secrets.map((name) => ({ value: name, label: name }))

  const set = (field: FieldName, value: string) => {
    setDone(false)
    setErrors((current) => ({ ...current, [field]: undefined }))
    setDraft((current) => ({ ...current, [field]: value }))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending.current) return
    const endpoint = draft.endpoint.trim()
    const defaultModel = models.includes(draft.defaultModel) ? draft.defaultModel : ''
    const invalid: Errors = {}
    const connectionId = draft.connectionId.trim()
    if (mode === 'add' && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(connectionId)) invalid.connectionId = t('validation.connectionId')
    if (!draft.providerType) invalid.providerType = t('validation.providerType')
    if (!isHttpsUrl(endpoint)) invalid.endpoint = t('validation.endpoint')
    if (!draft.secret) invalid.secret = t('validation.secret')
    if (!models.length || models.length > MAX_MODELS) invalid.models = t('validation.models', { max: MAX_MODELS })
    if (!defaultModel) invalid.defaultModel = t('validation.defaultModel')
    setErrors(invalid)
    setFailure(null)
    setDone(false)
    const first = (['connectionId', 'providerType', 'endpoint', 'secret', 'models', 'defaultModel'] as const).find((field) => invalid[field])
    if (first) { form.current?.querySelector<HTMLElement>(`[id="${id}-${first}"]`)?.focus(); return }
    sending.current = true
    setPending(true)
    try {
      const input = { providerType: draft.providerType, endpoint, secretRef: { workspaceSecret: draft.secret }, allowedModels: models, defaultModel }
      const displayName = draft.name.trim() || null
      const record = mode === 'default' ? await saveProvider(workspaceId, input)
        : mode === 'edit' ? await replaceConnection(workspaceId, (provider as Connection).connectionId, { ...input, displayName })
          : await createConnection(workspaceId, { ...input, displayName, connectionId })
      setSaved(record)
      setDraft(toDraft(record))
      setDone(true)
      onSaved()
    } catch (cause) {
      // The draft is left as typed.
      setFailure(failureOf(cause))
    } finally {
      sending.current = false
      setPending(false)
    }
  }

  const message = (field: FieldName) => errors[field] && <Text as="p" variant="body" tone="destructive" id={`${id}-${field}-error`} role="alert">{errors[field]}</Text>
  const described = (field: FieldName, help?: boolean) => [help ? `${id}-${field}-help` : null, errors[field] ? `${id}-${field}-error` : null].filter(Boolean).join(' ') || undefined
  const select = (field: 'providerType' | 'secret' | 'defaultModel', value: string, items: { value: string; label: string }[]) =>
    <SimpleSelect id={`${id}-${field}`} value={value} defaultValue="" placeholder={t(`placeholders.${field}`)} clearable={false} size="md" className="w-full min-w-0" disabled={pending}
      aria-invalid={errors[field] ? true : undefined} aria-describedby={described(field)} items={items} onValueChange={(next) => { if (next) set(field, next) }} />

  return <div className="min-w-0 max-w-2xl space-y-5">
    {mode === 'default' && !saved && !done && <Text as="p" variant="body" tone="muted" data-testid="ai-provider-none">{t('none')}</Text>}
    {saved?.auth && <Alert tone="warning" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t('replacesAuth')} />}
    {saved?.secretRef?.name && <Alert tone="warning" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t('replacesOperatorKey', { name: saved.secretRef.name })} />}
    <form ref={form} onSubmit={(event) => { void submit(event) }} noValidate className="min-w-0 space-y-5">
      {mode === 'add' && <Field invalid={Boolean(errors.connectionId)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-connectionId`}>{t('fields.connectionId')}</FieldLabel>
        <Input id={`${id}-connectionId`} type="text" size="md" value={draft.connectionId} readOnly={pending || done} invalid={Boolean(errors.connectionId)} aria-invalid={errors.connectionId ? true : undefined} aria-describedby={described('connectionId', true)}
          autoComplete="off" spellCheck={false} className={`w-full min-w-0 ${focusRing}`} onChange={(event) => set('connectionId', event.target.value)} />
        <Text as="span" variant="supporting" tone="muted" id={`${id}-connectionId-help`}>{t('help.connectionId')}</Text>
        {message('connectionId')}
      </Field>}
      {mode !== 'default' && <Field invalid={false} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-name`}>{t('fields.name')}</FieldLabel>
        <Input id={`${id}-name`} type="text" size="md" value={draft.name} maxLength={128} readOnly={pending} autoComplete="off" className={`w-full min-w-0 ${focusRing}`} onChange={(event) => set('name', event.target.value)} />
      </Field>}
      <Field invalid={Boolean(errors.providerType)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-providerType`}>{t('fields.providerType')}</FieldLabel>
        {select('providerType', draft.providerType, types.map((value) => ({ value, label: t(`providerTypes.${value}`, { defaultValue: value }) })))}
        {message('providerType')}
      </Field>
      <Field invalid={Boolean(errors.endpoint)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-endpoint`}>{t('fields.endpoint')}</FieldLabel>
        <Input id={`${id}-endpoint`} type="url" size="md" inputClassName={endpointHint ? 'h-9' : undefined} value={draft.endpoint} readOnly={pending} invalid={Boolean(errors.endpoint)} aria-invalid={errors.endpoint ? true : undefined} aria-describedby={[described('endpoint', true), endpointHint ? `${id}-endpoint-hint` : null].filter(Boolean).join(' ')}
          autoComplete="off" spellCheck={false} leadingIcon={undefined} trailingIcon={undefined} leadingAddon={undefined} trailingAddon={endpointHint ? <Text as="span" variant="supporting" tone="muted" id={`${id}-endpoint-hint`}>{t('help.endpointHint', { ending: endpointSuffix })}</Text> : undefined} className={`w-full min-w-0 ${endpointHint ? 'h-auto flex-wrap gap-y-0 [&>span]:w-full [&>span]:shrink [&>span]:pb-2' : ''} ${focusRing}`}
          onChange={(event) => set('endpoint', event.target.value)} />
        <Text as="span" variant="supporting" tone="muted" id={`${id}-endpoint-help`}>{t(endpointSuffix ? `help.endpoints.${draft.providerType}` : 'help.endpoint')}</Text>
        {message('endpoint')}
      </Field>
      <Field invalid={Boolean(errors.secret)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-secret`}>{t('fields.secret')}</FieldLabel>
        {select('secret', draft.secret, secretItems)}
        <Text as="span" variant="supporting" tone="muted">{secrets.length ? t('help.secret') : t('help.noSecrets')}</Text>
        <Link href="/console/workspace-secrets" tone="primary" underline="always" external={false} externalLabel="" className={focusRing}>{t('addSecret')}</Link>
        {message('secret')}
      </Field>
      <Field invalid={Boolean(errors.models)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-models`}>{t('fields.models')}</FieldLabel>
        <Textarea id={`${id}-models`} value={draft.models} readOnly={pending} invalid={Boolean(errors.models)} aria-invalid={errors.models ? true : undefined} aria-describedby={described('models', true)}
          rows={4} resize="vertical" size="md" spellCheck={false} className="min-w-0 font-mono" onChange={(event) => set('models', event.target.value)} />
        <Text as="span" variant="supporting" tone="muted" id={`${id}-models-help`}>{t('help.models')}</Text>
        {message('models')}
      </Field>
      <Field invalid={Boolean(errors.defaultModel)} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={`${id}-defaultModel`}>{t('fields.defaultModel')}</FieldLabel>
        {select('defaultModel', models.includes(draft.defaultModel) ? draft.defaultModel : '', models.map((value) => ({ value, label: value })))}
        {message('defaultModel')}
      </Field>
      {failure && <Alert tone="destructive" role="alert" title={t('errors.title')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(errorKey(failure))} data-testid="ai-provider-failure" />}
      <div aria-live="polite">{done && <Alert tone="success" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(mode === 'default' ? 'saved' : 'connections.saved')} />}</div>
      <Button type="submit" variant="primary" size="md" loading={pending} disabled={pending || (mode === 'add' && done)} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}>{t(mode === 'default' ? 'save' : 'connections.save')}</Button>
    </form>
  </div>
}
