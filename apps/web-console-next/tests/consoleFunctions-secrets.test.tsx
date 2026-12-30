import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getConsolePermissions, canPerformFunctionAction } from '@in-falcone/console-api/permissions'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-page.json'
import es from '../src/locales/es/pages.console-functions-page.json'
import { SecretsSection } from '../src/pages/consoleFunctions/SecretsSection'
import '../src/pages/consoleFunctions/copy'
import ConsoleFunctionsPage from '../src/pages/consoleFunctions'
import { action, actionPath, inventory, inventoryPath, query, versions3, activations } from './parity/pages/console-functions-page.manifest'
import { describeFailure } from '../src/pages/consoleFunctions/copy'
import { deployFunction, type DeployDraft } from '../src/pages/consoleFunctions/api'
import type { Fn } from '../src/pages/consoleFunctions/useFunctions'
import { login, strictFetch } from './shell-support'

const listPath = 'GET /v1/functions/workspaces/ws-1/secrets'
const draft: DeployDraft = { nativeEngine: true, actionName: 'fn', runtime: 'python:3.12', entrypoint: 'main', inlineCode: '', timeoutMs: '', memoryMb: '', secrets: ['db-password'] }
let requests: ReturnType<typeof strictFetch> | undefined

const context = vi.hoisted(() => ({ roles: ['workspace_admin'], value: {} as Record<string, unknown> }))
vi.mock('../src/shell/context', () => ({ useConsoleContext: () => context.value }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => getConsolePermissions(context.roles), useFunctionPermissions: (tenantId: string, workspaceId: string) => {
  const identity = { roles: context.roles, tenantId, workspaceIds: [workspaceId] }
  return { canMutate: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'deploy'), canInvoke: canPerformFunctionAction(identity, { id: workspaceId, tenant_id: tenantId }, 'invoke') }
} }))

const detailPath = actionPath(1)
const pageReads = (secrets: unknown) => ({
  [`GET ${inventoryPath}`]: inventory({ limit: 50, used: 3, remaining: 47 }),
  [`GET ${detailPath}`]: action(1, 'synthetic-hello'),
  [`GET ${detailPath}/versions${query}`]: versions3,
  [`GET ${detailPath}/activations${query}`]: activations(3),
  'GET /v1/functions/workspaces/synthetic-workspace/secrets': secrets,
})
async function openFunction(copy: typeof en) {
  render(<MemoryRouter><ConsoleFunctionsPage /></MemoryRouter>)
  await screen.findByRole('table', { name: copy.inventory.caption })
  fireEvent.click(screen.getByRole('radio', { name: 'synthetic-hello' }))
  await screen.findByTestId('functions-detail')
}

function show(overrides: { language?: string; canMutate?: boolean; draft?: DeployDraft } = {}) {
  const state = { draft: overrides.draft ?? draft }
  const setDraft = vi.fn((next: (current: DeployDraft) => DeployDraft) => { state.draft = next(state.draft) })
  const s = { workspaceId: 'ws-1', canMutate: overrides.canMutate ?? true, writeBlocked: overrides.canMutate === false, draft: state.draft, setDraft } as unknown as Fn
  render(<SecretsSection s={s} language={overrides.language ?? 'python'} />)
  return state
}

beforeEach(() => {
  login()
  context.roles = ['workspace_admin']
  context.value = { activeTenantId: 'synthetic-tenant', activeWorkspaceId: 'synthetic-workspace', loading: false, error: null, workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Workspace one' }], selectWorkspace: vi.fn(), reloadWorkspaces: vi.fn() }
})
afterEach(() => { requests?.verify(); requests = undefined; cleanup() })

for (const [locale, copy] of [['en', en], ['es', es]] as const) {
  test(`names are chosen from the workspace's secrets, used ones are shown and the example follows in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({ [listPath]: { items: [{ secretName: 'db-password' }, { secretName: 'api-key' }], page: { size: 2 } } })
    const state = show()
    expect(await screen.findByRole('checkbox', { name: 'db-password' })).toBeChecked()
    expect(screen.getByText(copy.secretChoice.used.replace('{names}', 'db-password'))).toBeVisible()
    expect(screen.getByTestId('functions-secrets')).toHaveTextContent('falcone.secret("db-password")')
    fireEvent.click(screen.getByRole('checkbox', { name: 'api-key' }))
    expect(state.draft.secrets).toEqual(['db-password', 'api-key'])
  })

  test(`without the list, names are shown only to someone who may deploy in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({ [listPath]: () => Response.json({ code: 'FORBIDDEN' }, { status: 403 }) })
    show()
    expect(await screen.findByText(copy.secretChoice.restricted)).toBeVisible()
    expect(screen.getByText(copy.secretChoice.used.replace('{names}', 'db-password'))).toBeVisible()
    expect(screen.queryByRole('checkbox')).toBeNull()
    cleanup()
    show({ canMutate: false })
    // Neither while the list is loading nor after the refusal does any part of the section name it.
    expect(screen.getByText(copy.secretChoice.loading)).toBeVisible()
    expect(screen.getByTestId('functions-secrets')).not.toHaveTextContent('db-password')
    expect(await screen.findByText(copy.secretChoice.restricted)).toBeVisible()
    expect(screen.getByTestId('functions-secrets')).not.toHaveTextContent('db-password')
    expect(screen.getByTestId('functions-secrets')).toHaveTextContent('falcone.secret("name")')
  })

  test(`a list that fails names nothing to someone who may not deploy in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({ [listPath]: () => Response.json({ code: 'UNAVAILABLE' }, { status: 502 }) })
    show({ canMutate: false })
    expect(await screen.findByText(copy.secretChoice.failed)).toBeVisible()
    expect(screen.getByTestId('functions-secrets')).not.toHaveTextContent('db-password')
  })

  test(`Go, Java and .NET say secrets are not available yet in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({})
    for (const language of ['go', 'java', 'dotnet']) {
      show({ language })
      expect(screen.getByText(copy.secretChoice.unavailable)).toBeVisible()
      cleanup()
    }
  })

  test(`secrets chosen before switching to an unsupported language can be removed in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({ [listPath]: { items: [{ secretName: 'db-password' }], page: { size: 1 } } })
    const state = { draft }
    function Switching() {
      const [current, setDraft] = useState(draft)
      const [language, setLanguage] = useState('python')
      state.draft = current
      const s = { workspaceId: 'ws-1', canMutate: true, writeBlocked: false, draft: current, setDraft } as unknown as Fn
      return <><button type="button" onClick={() => setLanguage('go')}>switch</button><SecretsSection s={s} language={language} /></>
    }
    render(<Switching />)
    expect(await screen.findByRole('checkbox', { name: 'db-password' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'switch' }))
    expect(screen.getByText(copy.secretChoice.unavailable)).toBeVisible()
    expect(screen.getByText(copy.secretChoice.remove)).toBeVisible()
    fireEvent.click(screen.getByRole('checkbox', { name: 'db-password' }))
    expect(state.draft.secrets).toEqual([])
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByText(copy.secretChoice.remove)).toBeNull()
  })

  test(`an unsupported language names no retained secret to someone who may not deploy in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch({})
    show({ language: 'go', canMutate: false })
    expect(screen.getByTestId('functions-secrets')).not.toHaveTextContent('db-password')
  })

  test(`refusals name the secret, and an unreadable one is not named, in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    const t = i18n.getFixedT(locale, 'pages.console-functions-page')
    expect(describeFailure(t, { status: 400, code: 'SECRET_TOO_SHORT', message: 'Workspace secret "pin" must be at least 8 characters long.' }, 'deploy')).toBe(copy.errors.secret.SECRET_TOO_SHORT.replace('{name}', 'pin'))
    expect(describeFailure(t, { status: 503, code: 'SECRET_UNAVAILABLE' }, 'invoke')).toBe(copy.errors.secret.SECRET_UNAVAILABLE)
  })
}

test('each of the three source languages has its own example', async () => {
  requests = strictFetch({ [listPath]: { items: [], page: { size: 0 } } })
  for (const language of ['python', 'javascript', 'typescript']) {
    show({ language, draft: { ...draft, secrets: [] } })
    await waitFor(() => expect(screen.getByTestId('functions-secrets')).toHaveTextContent('falcone.secret("name")'))
    cleanup()
  }
})

test('a deployment sends the chosen names and keeps an env mapping it had', async () => {
  const bodies: { execution: { secrets?: unknown } }[] = []
  requests = strictFetch({ 'PATCH /v1/functions/actions/fn-1': (init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return Response.json({}, { status: 202 }) } })
  const context = { tenantId: 't', workspaceId: 'ws-1', resourceId: 'fn-1', secretReferences: [{ secretName: 'db-password', mountAlias: 'DB' }] }
  await deployFunction('edit', context, { ...draft, secrets: ['db-password', 'api-key'] }, 'k')
  await deployFunction('edit', context, { ...draft, secrets: [] }, 'k')
  expect(bodies[0]!.execution.secrets).toEqual([{ name: 'db-password', env: 'DB' }, { name: 'api-key' }])
  expect(bodies[1]!.execution.secrets).toBeUndefined()
})

// The whole page, for someone who may read Functions but neither deploy nor list the secrets.
for (const [locale, copy] of [['en', en], ['es', es]] as const) {
  test(`no part of the Function page names a secret without the list or the right to deploy, in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    context.roles = ['workspace_viewer']
    requests = strictFetch(pageReads(() => Response.json({ code: 'FORBIDDEN' }, { status: 403 })))
    await openFunction(copy)
    expect(await screen.findByText(copy.secretChoice.restricted)).toBeVisible()
    for (const tab of ['detail', 'versions', 'activations', 'triggers', 'invoke', 'deploy'] as const) {
      fireEvent.click(screen.getByRole('tab', { name: copy.tabs[tab] }))
      await waitFor(() => expect(screen.getByRole('tab', { name: copy.tabs[tab] })).toHaveAttribute('aria-selected', 'true'))
      await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull())
      expect(document.body).not.toHaveTextContent('synthetic-secret')
      for (const field of document.querySelectorAll('input, textarea')) expect((field as HTMLInputElement).value).not.toContain('synthetic-secret')
    }
  })

  test(`the Function page names its secrets to someone who may deploy or read the list, in ${locale}`, async () => {
    await i18n.changeLanguage(locale)
    requests = strictFetch(pageReads(() => Response.json({ code: 'FORBIDDEN' }, { status: 403 })))
    await openFunction(copy)
    expect(screen.getByTestId('functions-detail')).toHaveTextContent('synthetic-secret')
    cleanup()
    requests.verify()
    context.roles = ['workspace_viewer']
    requests = strictFetch(pageReads({ items: [{ secretName: 'synthetic-secret' }], page: { size: 1 } }))
    await openFunction(copy)
    await waitFor(() => expect(screen.getByTestId('functions-detail')).toHaveTextContent('synthetic-secret'))
  })
}
