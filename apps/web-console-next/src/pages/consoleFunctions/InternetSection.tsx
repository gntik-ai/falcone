import { CodeBlock, Field, FieldDescription, FieldLabel, Text, Textarea } from '@gntik-ai/ui'
import { FormSection } from '@gntik-ai/blocks'
import type { Fn } from './useFunctions'
import { useCopy } from './copy'

export const httpExamples: Record<string, string> = {
  python: 'import falcone\n\ndef main(params):\n    r = falcone.http("GET", "https://api.example.com/")\n    return {"status": r["status"], "text": r["body"].decode("utf-8")}',
  javascript: 'export function main(params) {\n  const r = falcone.http("GET", "https://api.example.com/");\n  return { status: r.status, text: new TextDecoder().decode(r.body) };\n}',
  typescript: 'export function main(params: unknown): unknown {\n  const r = falcone.http("GET", "https://api.example.com/");\n  return { status: r.status, text: new TextDecoder().decode(r.body) };\n}',
}

export function InternetSection({ s, language, readOnly = false }: { s: Fn; language: string; readOnly?: boolean }) {
  const { t } = useCopy()
  const hosts = readOnly ? s.detail.data?.execution?.allowedHosts ?? [] : s.draft.allowedHosts ?? []
  const example = httpExamples[language]
  return <FormSection title={t('internet.title')} description={t('internet.help')} headingLevel="h3" divided={true} actions={undefined} labels={{}} className="min-w-0">
    {readOnly ? <Text variant="body" tone="default" className="break-words">{hosts.length ? hosts.join(', ') : t('internet.none')}</Text> : (example || hosts.some(host => host.trim())) && <Field invalid={false} disabled={s.writeBlocked} className="min-w-0">
      <FieldLabel htmlFor="functions-allowed-hosts">{t('internet.names')}</FieldLabel>
      <Textarea id="functions-allowed-hosts" value={hosts.join('\n')} onChange={event => s.setDraft(current => ({ ...current, allowedHosts: event.target.value.split('\n') }))} invalid={false} disabled={s.writeBlocked} rows={3} resize="vertical" size="md" spellCheck={false} autoComplete="off" className="min-w-0 font-mono" />
      <FieldDescription>{t(example ? 'internet.edit' : 'internet.remove')}</FieldDescription>
    </Field>}
    <Text variant="supporting" tone="muted">{t('internet.limits')}</Text>
    <Text variant="supporting" tone="muted">{t('internet.behavior')}</Text>
    {example ? <CodeBlock code={example} language={language === 'python' ? 'python' : language === 'typescript' ? 'ts' : 'js'} filename="" showLineNumbers={false} highlightLines={[]} defaultWrap={true} wrapToggle={false} copyable={false} maxHeight={undefined} highlight={undefined} label={t('internet.example')} className="min-w-0" /> : <Text variant="body" tone="muted">{t('internet.unavailable')}</Text>}
  </FormSection>
}

export const HTTP_CODES = ['HTTP_DENIED', 'HTTP_TIMEOUT', 'HTTP_LIMIT', 'HTTP_FAILED'] as const
export function HttpFailure({ code }: { code?: string }) {
  const { t } = useCopy()
  return HTTP_CODES.some(item => item === code) ? <Text role="status" variant="body" tone="default">{t('internet.failure', { code, explanation: t(`internet.errors.${code}`) })}</Text> : null
}
