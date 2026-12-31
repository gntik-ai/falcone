import { DEFAULT_FUNCTION_RUNTIMES } from './api'
import { useLayoutEffect, useRef } from 'react'
import { Alert, Field, FieldDescription, FieldLabel, Input, NumberInput, SimpleSelect, Text, Textarea } from '@gntik-ai/ui'
import { FormSection, StickyActionBar, ValidationSummary } from '@gntik-ai/blocks'
import type { DeployDraft } from './api'
import i18n from '../../i18n'
import { describeFailure, focusRing, useCopy } from './copy'
import { InternetSection } from './InternetSection'
import { SecretsSection } from './SecretsSection'

// How each language that names it differently writes the secret helper.
const SECRET_CALLS: Record<string, string> = { go: 'falcone.Secret', java: 'Falcone.secret', dotnet: 'Falcone.Secret' }
import { FailurePanel, FunctionStatus, Loading } from './States'
import { WRITE_REASON_ID } from './VersionsTab'
import { FIELD_IDS, usesNativeLimits, type Fn } from './useFunctions'

// The kit select cannot select an empty-string value, so the empty option uses this sentinel and maps to ''.
const NO_RUNTIME = '__no-runtime__'
const BASE_RUNTIMES = DEFAULT_FUNCTION_RUNTIMES
// The leading empty item is the legacy 'Selecciona un entorno' option (:1422-1431), so a chosen runtime can be cleared again.
// Legacy :468-471: the current runtime stays selectable even when it is not one of the defaults.
const runtimeOptions = (value: string) => (!value || BASE_RUNTIMES.includes(value) ? BASE_RUNTIMES : [value, ...BASE_RUNTIMES])
const numberOf = (text: string) => (text.trim() === '' || Number.isNaN(Number(text)) ? null : Number(text))

export function DeployTab({ s }: { s: Fn }) {
  const { t } = useCopy()
  const bar = useRef<HTMLDivElement>(null)
  const { draft, deployOp, issues } = s
  const languages = s.inventory.data?.sourceLanguages ?? []
  const selectedLanguage = languages.find(item => item.runtimeIds.includes(draft.runtime))
  const settingsLanguage = selectedLanguage?.language ?? ({ nodejs: 'javascript', python: 'python', typescript: 'typescript', go: 'go', java: 'java', dotnet: 'dotnet' } as Record<string, string>)[draft.runtime.split(':')[0]!] ?? 'python'
  const nativeLimits = usesNativeLimits(draft, languages)
  // A language describes its limits by having a note in the catalogs.
  const note = selectedLanguage && i18n.exists(`pages.console-functions-page:form.languageNotes.${selectedLanguage.language}`)
    ? t(`form.languageNotes.${selectedLanguage.language}`) : null
  const fixedEntryPoint = draft.nativeEngine === true && selectedLanguage?.fixedEntryPoint === true
  const creating = s.mode === 'create'
  const set = (field: keyof DeployDraft) => (value: string) => s.setDraft((current) => ({ ...current, [field]: value }))
  // The kit bar cannot disable each action independently: retry enables Save while an unchanged draft keeps Discard disabled.
  // Apply blocked-write state and its accessible reason to Save too.
  useLayoutEffect(() => {
    const save = bar.current?.querySelector('section button:last-of-type') as HTMLButtonElement | null
    const discard = bar.current?.querySelector('section button:first-of-type') as HTMLButtonElement | null
    if (discard) discard.disabled = !s.dirty || deployOp.busy
    if (!save) return
    if (s.writeBlocked || deployOp.busy) save.disabled = true
    if (s.writeReason) save.setAttribute('aria-describedby', WRITE_REASON_ID); else save.removeAttribute('aria-describedby')
  })
  const invalid = (id: string) => issues.some((issue) => issue.fieldId === id)
  if (!creating && s.detail.phase !== 'ok') return s.detail.failure
    ? <FailurePanel section="detail" failure={s.detail.failure} retry={s.retryDetail} retrying={s.detail.phase === 'loading'} />
    : <Loading label={t('detail.loading')} rows={4} columns={2} />
  const errors = issues.map((issue) => ({ fieldId: issue.fieldId, label: '', message: t(`form.${issue.message}`) }))
  return <form noValidate onSubmit={(event) => { event.preventDefault(); void s.submitDeploy() }} className="min-w-0 space-y-6" data-testid="functions-deploy" aria-label={t('form.title')}>
    {creating && !draft.nativeEngine && draft.runtime === 'python:3.12' && <Text variant="supporting" tone="muted">{t('form.settingsAfterCreation')}</Text>}
    {selectedLanguage?.language === 'typescript' && <Text variant="supporting" tone="muted">{t('form.typescriptNotChecked')}</Text>}
    {note && <Text variant="supporting" tone="muted">{note}</Text>}
    {errors.length > 0 && <ValidationSummary errors={errors} submitCount={s.submitCount} title={t('form.validationTitle')} labels={{ title: () => t('form.validationTitle') }} className="min-w-0" />}
    <FormSection title={t('form.identity')} description={t('form.identityHelp')} headingLevel="h3" divided={false} actions={undefined} labels={{}} className="min-w-0">
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Field invalid={invalid(FIELD_IDS.actionName)} disabled={false} className="min-w-0">
          <FieldLabel htmlFor={FIELD_IDS.actionName}>{t('form.actionName')}</FieldLabel>
          <Input id={FIELD_IDS.actionName} type="text" size="md" value={draft.actionName} disabled={!creating} invalid={invalid(FIELD_IDS.actionName)} autoComplete="off" spellCheck={false}
            leadingIcon={undefined} trailingIcon={undefined} leadingAddon={undefined} trailingAddon={undefined} className={`w-full min-w-0 font-mono ${focusRing}`} onChange={(event) => set('actionName')(event.target.value)} />
        </Field>
        <Field invalid={invalid(FIELD_IDS.runtime)} disabled={false} className="min-w-0">
          <FieldLabel htmlFor={FIELD_IDS.runtime}>{t('form.runtime')}</FieldLabel>
          <SimpleSelect id={FIELD_IDS.runtime} value={draft.runtime || NO_RUNTIME} placeholder={t('form.runtimePlaceholder')} clearable={false} size="md" className="w-full min-w-0"
            items={[{ value: NO_RUNTIME, label: t('form.runtimePlaceholder') }, ...Array.from(new Set([...runtimeOptions(draft.runtime), ...languages.flatMap(item => item.runtimeIds)])).map((runtime) => ({ value: runtime, label: languages.find(item => item.runtimeIds.includes(runtime)) ? t(`form.languages.${languages.find(item => item.runtimeIds.includes(runtime))!.language}`) + ` (${runtime})` : runtime }))]} onValueChange={(value) => {
              const runtime = !value || value === NO_RUNTIME ? '' : value
              const language = languages.find(item => item.runtimeIds.includes(runtime))
              s.setDraft(current => ({
                ...current, runtime,
                ...(creating && language ? {
                  nativeEngine: true,
                  inlineCode: !current.inlineCode.trim() || languages.some(item => item.starterExample === current.inlineCode)
                    ? language.starterExample : current.inlineCode,
                  entrypoint: language.fixedEntryPoint || !current.entrypoint.trim() || languages.some(item => item.entryPoint === current.entrypoint)
                    ? language.entryPoint : current.entrypoint,
                  environment: '',
                } : {}),
              }))
            }} />
        </Field>
        <Field invalid={invalid(FIELD_IDS.entrypoint)} disabled={false} className="min-w-0 md:col-span-2">
          <FieldLabel htmlFor={FIELD_IDS.entrypoint}>{t('form.entrypoint')}</FieldLabel>
          <Input id={FIELD_IDS.entrypoint} type="text" size="md" value={draft.entrypoint} readOnly={fixedEntryPoint} invalid={invalid(FIELD_IDS.entrypoint)} autoComplete="off" spellCheck={false}
            leadingIcon={undefined} trailingIcon={undefined} leadingAddon={undefined} trailingAddon={undefined} className={`w-full min-w-0 font-mono ${focusRing}`} onChange={(event) => set('entrypoint')(event.target.value)} />
        </Field>
      </div>
    </FormSection>
    <FormSection title={t('form.limits')} description={t('form.limitsHelp')} headingLevel="h3" divided={true} actions={undefined} labels={{}} className="min-w-0">
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Field invalid={invalid(FIELD_IDS.timeoutMs)} disabled={false} className="min-w-0">
          <FieldLabel htmlFor={FIELD_IDS.timeoutMs}>{t(nativeLimits ? 'form.nativeTimeout' : 'form.timeout')}</FieldLabel>
          <NumberInput invalid={invalid(FIELD_IDS.timeoutMs)} id={FIELD_IDS.timeoutMs} value={nativeLimits && numberOf(draft.timeoutMs) !== null ? Number(draft.timeoutMs) / 1000 : numberOf(draft.timeoutMs)} onValueChange={(value) => set('timeoutMs')(value === null ? '' : String(nativeLimits ? value * 1000 : value))} size="md" hideSteppers={true} className="w-full min-w-0" />
          {invalid(FIELD_IDS.timeoutMs) && <FieldDescription>{t('form.timeoutInvalid')}</FieldDescription>}
        </Field>
        <Field invalid={invalid(FIELD_IDS.memoryMb)} disabled={false} className="min-w-0">
          <FieldLabel htmlFor={FIELD_IDS.memoryMb}>{t(nativeLimits ? 'form.nativeMemory' : 'form.memory')}</FieldLabel>
          <NumberInput invalid={invalid(FIELD_IDS.memoryMb)} id={FIELD_IDS.memoryMb} value={numberOf(draft.memoryMb)} onValueChange={(value) => set('memoryMb')(value === null ? '' : String(value))} size="md" hideSteppers={true} className="w-full min-w-0" />
          {invalid(FIELD_IDS.memoryMb) && <FieldDescription>{t('form.memoryInvalid')}</FieldDescription>}
        </Field>
      </div>
    </FormSection>
    {nativeLimits && <Field invalid={invalid('functions-environment')} disabled={s.writeBlocked} className="min-w-0">
      <FieldLabel htmlFor="functions-environment">{t('form.settings')}</FieldLabel>
      <Textarea id="functions-environment" value={draft.environment ?? ''} onChange={(event) => set('environment')(event.target.value)} invalid={invalid('functions-environment')} disabled={s.writeBlocked} rows={4} resize="vertical" size="md" spellCheck={false} autoComplete="off" className="min-w-0 font-mono" />
      <FieldDescription>{t('form.settingsHelp')} {t(`form.settingsRead.${settingsLanguage}`)}</FieldDescription>
    </Field>}
    <FormSection title={t('form.code')} description={t('form.codeHelp')} headingLevel="h3" divided={true} actions={undefined} labels={{}} className="min-w-0">
      <Field invalid={false} disabled={false} className="min-w-0">
        <FieldLabel htmlFor={FIELD_IDS.inlineCode}>{t('form.inlineCode')}</FieldLabel>
        <Textarea id={FIELD_IDS.inlineCode} value={draft.inlineCode} onChange={(event) => set('inlineCode')(event.target.value)} invalid={false} disabled={false} rows={10} resize="vertical" size="md" spellCheck={false} autoComplete="off" className="min-w-0 font-mono" />
        <FieldDescription className="sr-only">{t('form.codeHelp')}</FieldDescription>
      </Field>
    </FormSection>
    {draft.nativeEngine && <InternetSection s={s} language={settingsLanguage} />}
    {draft.nativeEngine && selectedLanguage && <SecretsSection s={s} language={selectedLanguage.language} />}
    {deployOp.data?.warnings?.map((warning) => <div key={warning.code} role="status" data-testid="functions-deploy-warning" className="min-w-0"><Alert tone="warning" title={t('form.warningTitle')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel=""
      description={i18n.exists(`pages.console-functions-page:form.warnings.${warning.code}`) ? t(`form.warnings.${warning.code}`, { call: SECRET_CALLS[settingsLanguage] ?? 'falcone.secret' }) : warning.message} /></div>)}
    {deployOp.failure && <FailurePanel section="deploy" failure={deployOp.failure} message={describeFailure(t, deployOp.failure, 'deploy')} retry={() => void s.submitDeploy()} retrying={deployOp.busy} />}
    {deployOp.data && <div role="status" data-testid="functions-deploy-result" className="min-w-0"><Alert tone="success" title={t('form.acceptedTitle')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel=""
      description={<span className="flex min-w-0 flex-wrap items-center gap-2">{deployOp.data.status && <FunctionStatus value={deployOp.data.status} />}{deployOp.data.resourceId && <Text as="span" variant="body" tone="default" className="break-all">{t('form.resource', { id: deployOp.data.resourceId })}</Text>}</span>} /></div>}
    <div ref={bar} className="min-w-0">
      <StickyActionBar dirty={s.dirty || s.builds.data?.items[0]?.status === 'failed'} saving={deployOp.busy} onSave={() => void s.submitDeploy()} onCancel={s.discardDraft} dirtyMessage={t(s.dirty ? 'form.dirty' : 'form.retryFailedBuild')} cleanMessage={t('form.clean')} saveLabel={t(creating ? 'form.create' : 'form.update')} cancelLabel={t('form.discard')} hideWhenClean={false} aria-label={t('form.actionBar')} className="min-w-0" />
    </div>
  </form>
}
