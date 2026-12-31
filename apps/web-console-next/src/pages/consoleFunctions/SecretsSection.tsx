import { useCallback, useEffect, useState } from 'react'
import { Button, CodeBlock, Text } from '@gntik-ai/ui'
import { FormSection } from '@gntik-ai/blocks'
import { failureOf, listSecrets, readSecretName } from '../consoleWorkspaceSecrets/api'
import { focusRing, useCopy } from './copy'
import type { Fn } from './useFunctions'

const MAX_SECRETS = 16
// The languages whose Functions can read workspace secrets, with the call written in each.
const EXAMPLES: Record<string, { language: string; code: (name: string) => string }> = {
  python: { language: 'python', code: (name) => `import falcone\n\ndef main(params):\n    password = falcone.secret("${name}")\n    return {"ok": True}` },
  javascript: { language: 'js', code: (name) => `export function main(params) {\n  const password = falcone.secret("${name}");\n  return { ok: true };\n}` },
  typescript: { language: 'ts', code: (name) => `export function main(params: unknown): { ok: boolean } {\n  const password: string = falcone.secret("${name}");\n  return { ok: true };\n}` },
  go: { language: 'go', code: (name) => `package main\n\nimport "falcone.local/go-profile/bindings"\n\nfunc Main(params map[string]any) (any, error) {\n\tpassword, err := falcone.Secret("${name}")\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\treturn map[string]any{"ok": password != ""}, nil\n}` },
  java: { language: 'java', code: (name) => `import java.util.Map;\n\npublic class Function {\n    public static Object main(Map<String, Object> params) {\n        String password = Falcone.secret("${name}");\n        return Map.of("ok", !password.isEmpty());\n    }\n}` },
  dotnet: { language: 'csharp', code: (name) => `using System.Text.Json.Nodes;\n\npublic static class Function {\n    public static JsonNode? Main(JsonObject p) {\n        var password = Falcone.Secret("${name}");\n        return new JsonObject { ["ok"] = password.Length > 0 };\n    }\n}` },
}

type Names = { phase: 'loading' } | { phase: 'ok'; names: string[] } | { phase: 'restricted' } | { phase: 'failed' }

async function allSecretNames(workspaceId: string, signal: AbortSignal) {
  const names: string[] = []
  let after: string | null | undefined
  do {
    const page = await listSecrets(workspaceId, after, signal)
    names.push(...(page.items ?? []).map(readSecretName).filter(Boolean))
    after = page.page?.nextCursor
  } while (after)
  return names
}

// The workspace's secret names, as far as the reader may list them.
export function useSecretNames(workspaceId: string, enabled: boolean) {
  const [list, setList] = useState<Names>({ phase: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((count) => count + 1), [])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setList({ phase: 'loading' })
    allSecretNames(workspaceId, controller.signal).then(
      (names) => { if (!controller.signal.aborted) setList({ phase: 'ok', names }) },
      (cause) => { if (!controller.signal.aborted) setList({ phase: failureOf(cause).status === 403 ? 'restricted' : 'failed' }) })
    return () => controller.abort()
  }, [workspaceId, enabled, attempt])
  return { list, retry }
}

export function SecretsSection({ s, language }: { s: Fn; language: string }) {
  const { t } = useCopy()
  const example = EXAMPLES[language]
  const { list, retry } = useSecretNames(s.workspaceId, Boolean(example))
  const chosen = s.draft.secrets ?? []
  const toggle = (name: string, on: boolean) => s.setDraft((current) => {
    const others = (current.secrets ?? []).filter((item) => item !== name)
    return { ...current, secrets: on ? [...others, name] : others }
  })
  const choices = (names: string[]) => <fieldset disabled={s.writeBlocked} className="grid min-w-0 gap-2 md:grid-cols-2">
    <legend className="sr-only">{t('secretChoice.choose')}</legend>
    {names.map((name) => <label key={name} className="flex min-w-0 items-center gap-2 text-sm text-foreground">
      <input type="checkbox" className={focusRing} checked={chosen.includes(name)} disabled={!chosen.includes(name) && chosen.length >= MAX_SECRETS} onChange={(event) => toggle(name, event.target.checked)} />
      <span className="min-w-0 break-all font-mono">{name}</span>
    </label>)}
  </fieldset>
  if (!example) return null
  // The example names a secret only to someone who may read the list or may deploy.
  const shown = list.phase === 'ok' || s.canMutate ? chosen[0] : undefined
  // Without the list, the names in use are shown only to someone who may deploy.
  const used = <Text variant="body" tone="default" className="break-words">{chosen.length ? t('secretChoice.used', { names: chosen.join(', ') }) : t('secretChoice.none')}</Text>
  const body = <div className="min-w-0 space-y-3">
    {list.phase === 'loading' && <Text variant="supporting" tone="muted" role="status">{t('secretChoice.loading')}</Text>}
    {list.phase === 'restricted' && <>
      <Text variant="supporting" tone="muted">{t('secretChoice.restricted')}</Text>
      {s.canMutate && used}
    </>}
    {list.phase === 'failed' && <>
      <Text variant="supporting" tone="muted" role="alert">{t('secretChoice.failed')}</Text>
      {s.canMutate && used}
      <Button type="button" variant="secondary" size="md" className={focusRing} onClick={retry}>{t('secretChoice.retry')}</Button>
    </>}
    {list.phase === 'ok' && <>
      {used}
      {list.names.length === 0 && <Text variant="supporting" tone="muted">{t('secretChoice.empty')}</Text>}
      {choices([...new Set([...list.names, ...chosen])])}
    </>}
    <CodeBlock code={example.code(shown ?? 'name')} language={example.language} filename="" showLineNumbers={false} highlightLines={[]} defaultWrap={true} wrapToggle={false} copyable={false} maxHeight={undefined} highlight={undefined} label={t('secretChoice.example')} className="min-w-0" />
  </div>
  return <div data-testid="functions-secrets" className="min-w-0">
    <FormSection title={t('secretChoice.title')} description={t('secretChoice.help')} headingLevel="h3" divided={true} actions={undefined} labels={{}} className="min-w-0">{body}</FormSection>
  </div>
}
