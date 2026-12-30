import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import '../src/pages/consoleFunctions/copy'
import en from '../src/locales/en/pages.console-functions-page.json'
import es from '../src/locales/es/pages.console-functions-page.json'
import { describeFailure } from '../src/pages/consoleFunctions/copy'
import { InternetSection, HttpFailure, HTTP_CODES } from '../src/pages/consoleFunctions/InternetSection'
import { deployFunction, type DeployDraft } from '../src/pages/consoleFunctions/api'
import type { Fn } from '../src/pages/consoleFunctions/useFunctions'
import { DetailTab } from '../src/pages/consoleFunctions/DetailTab'
import { action } from './parity/pages/console-functions-page.manifest'
import { login, strictFetch } from './shell-support'

afterEach(cleanup)
for (const [locale, copy] of [['en', en], ['es', es]] as const) {
  test(`host names can be added and removed only by deployers in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    let draft: DeployDraft = { nativeEngine: true, actionName: 'example', runtime: 'python:3.12', inlineCode: 'def main(params): return params', entrypoint: 'main', memoryMb: '128', timeoutMs: '1000', allowedHosts: [] }
    const s = { draft, writeBlocked: false, setDraft: vi.fn((update: (value: DeployDraft) => DeployDraft) => { draft = update(draft) }) } as unknown as Fn
    const view = render(<InternetSection s={s} language="python" />)
    const input = screen.getByRole('textbox', { name: copy.internet.names })
    fireEvent.change(input, { target: { value: 'api.example.com\nother.example.com' } })
    expect(draft.allowedHosts).toEqual(['api.example.com', 'other.example.com'])
    view.rerender(<InternetSection s={{ ...s, draft }} language="python" />)
    fireEvent.change(input, { target: { value: 'other.example.com' } })
    expect(draft.allowedHosts).toEqual(['other.example.com'])
    view.rerender(<InternetSection s={{ ...s, draft, writeBlocked: true }} language="python" />)
    expect(input).toBeDisabled()
    expect(screen.getByText(copy.internet.limits)).toBeVisible()
    expect(screen.getByText(copy.internet.behavior)).toBeVisible()
    login()
    let sent: Record<string, unknown> = {}
    const requests = strictFetch({ 'POST /v1/functions/actions': async (init: RequestInit) => { sent = JSON.parse(String(init.body)); return Response.json({ status: 'accepted' }) } })
    await deployFunction('create', { tenantId: 't', workspaceId: 'w', resourceId: null }, { ...draft, allowedHosts: ['  other.example.com  ', '   ', ''] }, 'internet-test')
    expect((sent.execution as Record<string, unknown>).allowedHosts).toEqual(['other.example.com'])
    await deployFunction('create', { tenantId: 't', workspaceId: 'w', resourceId: null }, { ...draft, allowedHosts: [] }, 'internet-clear')
    expect((sent.execution as Record<string, unknown>).allowedHosts).toEqual([])
    requests.verify()
    expect(describeFailure(i18n.getFixedT(locale, 'pages.console-functions-page'), { status: 400, code: 'HTTP_EGRESS_DISABLED' }, 'deploy')).toBe(copy.internet.disabled)
    expect(describeFailure(i18n.getFixedT(locale, 'pages.console-functions-page'), { status: 400, code: 'HTTP_HOST_NOT_ALLOWED', message: 'Invalid host: \"bad.example.com:443\".' }, 'deploy')).toContain('bad.example.com:443')
  })
  test(`installation configuration failures ask for administrator help in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    expect(describeFailure(i18n.getFixedT(locale, 'pages.console-functions-page'), { status: 400, code: 'HTTP_EGRESS_MISCONFIGURED' }, 'deploy')).toBe(copy.internet.misconfigured)
  })
  test(`only native Function details show Internet access in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const data = { ...action(1, 'example'), nativeEngine: false }
    const s = { detail: { phase: 'ok', data }, builds: {}, versions: { phase: 'ok', data: { items: [] } }, inventory: {}, canMutate: true } as unknown as Fn
    const view = render(<DetailTab s={s} />)
    expect(screen.queryByText(copy.internet.title)).not.toBeInTheDocument()
    view.rerender(<DetailTab s={{ ...s, detail: { phase: 'ok', data: { ...data, nativeEngine: true } } } as unknown as Fn} />)
    expect(screen.getByText(copy.internet.title)).toBeVisible()
  })
  for (const language of ['go', 'java', 'dotnet']) test(`unsupported ${language} permits removing existing hosts in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    let draft = { allowedHosts: ['api.example.com'] } as DeployDraft
    const s = { draft, writeBlocked: false, setDraft: (update: (value: DeployDraft) => DeployDraft) => { draft = update(draft) } } as Fn
    const view = render(<InternetSection s={s} language={language} />)
    expect(screen.getByText(copy.internet.remove)).toBeVisible()
    fireEvent.change(screen.getByRole('textbox', { name: copy.internet.names }), { target: { value: '' } })
    expect(draft.allowedHosts?.filter(Boolean)).toEqual([])
    view.rerender(<InternetSection s={{ ...s, draft }} language={language} />)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByText(copy.internet.unavailable)).toBeVisible()
  })
  for (const language of ['python', 'javascript', 'typescript', 'go', 'java', 'dotnet']) test(`Internet access explains ${language} in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const s = { detail: { data: { execution: { allowedHosts: ['api.example.com'] } } } } as unknown as Fn
    const view = render(<InternetSection s={s} language={language} readOnly={true} />)
    expect(screen.getByText('api.example.com')).toBeVisible()
    if (['python', 'javascript', 'typescript'].includes(language)) expect(view.container).toHaveTextContent('falcone.http(')
    else expect(screen.getByText(copy.internet.unavailable)).toBeVisible()
  })
  for (const code of HTTP_CODES) test(`${code} is explained in plain words in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    render(<HttpFailure code={code} />)
    expect(screen.getByRole('status')).toHaveTextContent(copy.internet.errors[code])
  })
}
