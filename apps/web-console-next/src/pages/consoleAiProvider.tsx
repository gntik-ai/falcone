import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Alert, Button, EmptyState, Field, FieldLabel, Input, Link, Page, SimpleSelect, Text, Textarea } from '@gntik-ai/ui'
import { ErrorPanel, PageHeader, TableSkeleton } from '@gntik-ai/blocks'
import { useConsoleContext } from '../shell/context'
import { isHttpsUrl, parseModels, PROVIDER_TYPES, readProvider, readSecretNames, saveProvider, type Provider } from './consoleAiProvider/api'
import { useCopy } from './consoleAiProvider/copy'

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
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

interface Draft { providerType: string; endpoint: string; secret: string; models: string; defaultModel: string }
type FieldName = keyof Draft
type Errors = Partial<Record<FieldName, string>>
interface Failure { status?: number; code?: string }

const failureOf = (cause: unknown): Failure => {
  const error = (cause && typeof cause === 'object' ? cause : {}) as Failure
  return { status: typeof error.status === 'number' ? error.status : undefined, code: typeof error.code === 'string' ? error.code : undefined }
}

const toDraft = (provider: Provider | null): Draft => ({
  providerType: provider?.providerType ?? '',
  endpoint: provider?.endpoint ?? '',
  secret: provider?.secretRef?.workspaceSecret ?? '',
  models: (provider?.allowedModels ?? []).join('\n'),
  defaultModel: provider?.defaultModel ?? '',
})

// The server's refusals in plain words; its raw message is not shown.
const REFUSALS: Record<string, string> = {
  BYOK_WORKSPACE_SECRET_NOT_FOUND: 'errors.secretNotFound',
  BYOK_WORKSPACE_SECRET_UNRESOLVED: 'errors.secretUnchecked',
  BYOK_SECRET_REF_NOT_ALLOWED: 'errors.secretNotAllowed',
  BYOK_ENDPOINT_BLOCKED: 'errors.endpointBlocked',
}
function errorKey({ status, code }: Failure) {
  if (code && REFUSALS[code]) return REFUSALS[code]
  if (status === undefined) return 'errors.network'
  if (status === 403) return 'errors.forbidden'
  if (status === 404) return 'errors.notFound'
  if (status === 501) return 'errors.unavailable'
  return 'errors.failed'
}

function Form({ workspaceId, provider, secrets }: { workspaceId: string; provider: Provider | null; secrets: string[] }) {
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
    if (!draft.providerType) invalid.providerType = t('validation.providerType')
    if (!isHttpsUrl(endpoint)) invalid.endpoint = t('validation.endpoint')
    if (!draft.secret) invalid.secret = t('validation.secret')
    if (!models.length || models.length > MAX_MODELS) invalid.models = t('validation.models', { max: MAX_MODELS })
    if (!defaultModel) invalid.defaultModel = t('validation.defaultModel')
    setErrors(invalid)
    setFailure(null)
    setDone(false)
    const first = (['providerType', 'endpoint', 'secret', 'models', 'defaultModel'] as const).find((field) => invalid[field])
    if (first) { form.current?.querySelector<HTMLElement>(`[id="${id}-${first}"]`)?.focus(); return }
    sending.current = true
    setPending(true)
    try {
      const record = await saveProvider(workspaceId, { providerType: draft.providerType, endpoint, secretRef: { workspaceSecret: draft.secret }, allowedModels: models, defaultModel })
      setSaved(record)
      setDraft(toDraft(record))
      setDone(true)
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
    {!saved && !done && <Text as="p" variant="body" tone="muted" data-testid="ai-provider-none">{t('none')}</Text>}
    {saved?.auth && <Alert tone="warning" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t('replacesAuth')} />}
    {saved?.secretRef?.name && <Alert tone="warning" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t('replacesOperatorKey', { name: saved.secretRef.name })} />}
    <form ref={form} onSubmit={(event) => { void submit(event) }} noValidate className="min-w-0 space-y-5">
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
      <div aria-live="polite">{done && <Alert tone="success" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t('saved')} />}</div>
      <Button type="submit" variant="primary" size="md" loading={pending} disabled={pending} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}>{t('save')}</Button>
    </form>
  </div>
}

type Loaded = { status: 'loading' } | { status: 'failed'; failure: Failure } | { status: 'ready'; provider: Provider | null; secrets: string[] }

function Surface({ workspaceId }: { workspaceId: string }) {
  const { t } = useCopy()
  const [state, setState] = useState<Loaded>({ status: 'loading' })
  const request = useRef(0)
  const load = useCallback(() => {
    const mine = ++request.current
    setState({ status: 'loading' })
    Promise.all([readProvider(workspaceId), readSecretNames(workspaceId)]).then(
      ([provider, secrets]) => { if (request.current === mine) setState({ status: 'ready', provider, secrets }) },
      (cause: unknown) => { if (request.current === mine) setState({ status: 'failed', failure: failureOf(cause) }) })
  }, [workspaceId])
  useEffect(() => { load(); return () => { request.current += 1 } }, [load])

  if (state.status === 'loading') return <section role="status" aria-label={t('loading')} aria-busy={true} className="min-w-0"><TableSkeleton rows={4} columns={1} label={t('loading')} className="min-w-0" /></section>
  if (state.status === 'failed') {
    const message = t(errorKey(state.failure))
    return <ErrorPanel title={t('loadError')} message={message} code={state.failure.status ?? null} requestId="" details="" secondaryAction={null} titleAs="h2" announce={true} retryLabel={t('errorPanel.retry')} retrying={false} className="min-w-0" onRetry={load}
      labels={{ title: t('loadError'), message, support: t('errorPanel.support'), retry: t('errorPanel.retry'), retrying: t('errorPanel.retrying'), retryingStatus: t('errorPanel.retrying'), requestId: t('errorPanel.requestId'), copyRequestId: t('errorPanel.copyRequestId'), copied: t('errorPanel.copied'), requestIdCopied: t('errorPanel.copied'), details: t('errorPanel.details') }} />
  }
  return <Form workspaceId={workspaceId} provider={state.provider} secrets={state.secrets} />
}

function WorkspaceGate() {
  const { t } = useCopy()
  const context = useConsoleContext()
  if (context.loading) return <section role="status" aria-label={t('workspace.loading')}><TableSkeleton rows={2} columns={1} label={t('workspace.loading')} className="min-w-0" /></section>
  const action = context.workspaces.length
    ? <Field invalid={false} disabled={false} className="w-full min-w-0"><FieldLabel htmlFor="ai-provider-workspace">{t('workspace.label')}</FieldLabel>
      <SimpleSelect id="ai-provider-workspace" value="" defaultValue="" placeholder={t('workspace.placeholder')} clearable={false} size="md" className="w-full min-w-0"
        items={context.workspaces.map((item) => ({ value: item.workspaceId, label: item.displayName }))} onValueChange={(value) => { if (value) context.selectWorkspace(value) }} /></Field>
    : null
  return <EmptyState icon={undefined} title={t('workspace.title')} description={t('workspace.description')} titleAs="h2" bordered={false} size="md" secondaryAction={null} className="min-w-0" primaryAction={action} />
}

export default function ConsoleAiProviderPage() {
  const { t } = useCopy()
  const context = useConsoleContext()
  const id = context.activeWorkspaceId
  const workspace = context.workspaces.find((item) => item.workspaceId === id)
  const meta = id ? [{ label: t('activeWorkspace'), value: workspace?.displayName ?? id, icon: undefined, mono: false }] : []
  return <Page width="wide" title={null} description={null} actions={null} actionBar={null} actionBarLabel={t('title')} className="console-ai-provider min-w-0 space-y-6 break-words" data-testid="console-ai-provider-page"
    header={<PageHeader as="div" wrapTitle={true} titleRef={undefined} tab="" defaultTab="" onTabChange={undefined} title={t('title')} description={t('description')} breadcrumbs={[]} status="" statuses={{}} meta={meta} tabs={null} actions={[]}
      labels={{ title: t('title'), description: t('description'), moreActions: t('title'), sections: t('title') }} />}>
    {id ? <Surface key={id} workspaceId={id} /> : <WorkspaceGate />}
  </Page>
}
