import { StrictMode } from 'react'
import { screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import ConsoleRuntimePage from '../src/pages/consoleRuntime'
import { RouteDocumentTitle } from '../src/shell/RouteDocumentTitle'
import { appRoutes } from '../src/router'
import { ConsoleContextProvider } from '../src/shell/context'
import { login, renderWithSession, strictFetch, tenantUrl } from './shell-support'
import i18n from '../src/i18n'
import es from '../src/locales/es/pages.console-runtime-page.json'
import en from '../src/locales/en/pages.console-runtime-page.json'

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())
function open(role: string) {
  login([role])
  requests = strictFetch({ [`GET ${tenantUrl}`]: { items: [] } })
  return renderWithSession(<StrictMode><ConsoleContextProvider><RouteDocumentTitle routes={appRoutes} /><ConsoleRuntimePage /></ConsoleContextProvider></StrictMode>, { route: '/console/runtime' })
}

test.each(['es', 'en'] as const)('reports absent native worker status without substituting retired engine health in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  open('platform_auditor')
  expect(await screen.findByRole('heading', { name: copy.title })).toBeVisible()
  expect(screen.getByRole('status')).toHaveTextContent(copy.nativeStatusAbsent)
  const link = screen.getByRole('link', { name: copy.inspectFunctions })
  expect(link).toHaveAttribute('href', '/console/functions')
  link.focus(); expect(link).toHaveFocus()
  expect(screen.getByRole('link', { name: copy.inspectHostedMcp })).toHaveAttribute('href', '/console/mcp/servers')
  expect(document.title).toBe(`${i18n.t('routeTitles.console_runtime', { ns: 'common' })} | Falcone`)
  expect(document.body.textContent).not.toMatch(/knative|openwhisk/i)
  expect(requests.mock.mock.calls.some(([path]) => String(path).includes('/runtime/'))).toBe(false)
})

test.each(['es', 'en'] as const)('retains the platform observer guard in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'es' ? es : en
  for (const role of ['member', 'tenant_admin', 'tenant_owner']) {
    const view = open(role)
    expect(await screen.findByRole('heading', { name: copy.denialTitle })).toBeVisible()
    expect(screen.queryByText(copy.nativeStatusAbsent)).toBeNull()
    view.unmount()
  }
})

test.each(['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor'])('allows observer %s to inspect the available native status information', async (role) => {
  open(role)
  expect(await screen.findByText(es.nativeStatusAbsent)).toBeVisible()
})
