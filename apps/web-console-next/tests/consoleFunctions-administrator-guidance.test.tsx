import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import ConsoleFunctionRegistryPage from '../src/pages/consoleFunctionRegistry'
import registryCopy from '../src/locales/en/pages.console-function-registry-page.json'
import ConsoleFunctionsDataPage from '../src/pages/consoleFunctionsData'
import dataCopy from '../src/locales/en/pages.console-functions-data-page.json'
import ConsoleFunctionsPage from '../src/pages/consoleFunctions'
import i18n from '../src/i18n'
import en from '../src/locales/en/pages.console-functions-page.json'
import { inventory, inventoryPath, actionPath, versions3 } from './parity/pages/console-functions-page.manifest'
import { login, renderWithSession, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({
    activeTenantId: 'synthetic-tenant',
    activeWorkspaceId: 'synthetic-workspace',
    loading: false,
    error: null,
    workspaces: [{ workspaceId: 'synthetic-workspace', displayName: 'Workspace one' }],
  }),
}))

let requests: ReturnType<typeof strictFetch>
afterEach(() => requests?.verify())

test('a tenant administrator without a workspace role sees deployment advice that does not send them to another administrator', async () => {
  await i18n.changeLanguage('en')
  login(['tenant_admin'], ['synthetic-tenant'], ['synthetic-workspace'])
  requests = strictFetch({
    [`GET ${inventoryPath}`]: inventory({ limit: 50, used: 3, remaining: 47 }),
  })

  renderWithSession(<ConsoleFunctionsPage />, { route: '/console/functions' })
  await screen.findByRole('table', { name: en.inventory.caption })

  const deploy = screen.getByRole('button', { name: en.deploy })
  expect(deploy).toBeDisabled()
  const notice = document.getElementById(deploy.getAttribute('aria-describedby')!)!
  expect(notice).toBeVisible()
  expect(notice).toHaveTextContent(en.write.adminRoleRequired)
  expect(within(notice).getByRole('link', { name: en.write.membersLink })).toHaveAttribute('href', '/console/members')
  expect(notice, 'Administrators need instructions to grant themselves a workspace role before entering a function, rather than advice to ask an administrator.').not.toHaveTextContent(/ask an? (?:organization|tenant) owner or administrator/i)
})

const sourcePermissions = (allowed: boolean) => ({ canBuildFromSource: allowed, sourceLanguages: [{ runtimeIds: ['nodejs:20', 'nodejs:18', 'python:3.12'], language: 'javascript', entryPoint: 'main', plainSettings: true, starterExample: 'exports.main = () => ({})' }] })

test.each([true, false])('manage shows source build permission before input: tester=%s', async (allowed) => {
  await i18n.changeLanguage('en')
  login(['workspace_developer'], ['synthetic-tenant'], ['synthetic-workspace'])
  requests = strictFetch({ [`GET ${inventoryPath}`]: { ...inventory({ limit: 50, used: 3, remaining: 47 }), ...sourcePermissions(allowed) } })
  renderWithSession(<ConsoleFunctionsPage />, { route: '/console/functions' })
  await screen.findByRole('table', { name: en.inventory.caption })
  expect(screen.queryByText(en.write.sourceBuildNotAllowed) !== null).toBe(!allowed)
  const deploy = screen.getByRole('button', { name: en.deploy })
  expect(screen.queryByLabelText(en.form.actionName)).toBeNull()
  if (!allowed) {
    expect(deploy).toBeDisabled()
    expect(document.getElementById(deploy.getAttribute('aria-describedby')!)).toHaveTextContent(en.write.sourceBuildNotAllowed)
  } else {
    expect(deploy).toBeEnabled()
    fireEvent.click(deploy)
    fireEvent.change(await screen.findByLabelText(en.form.actionName), { target: { value: 'sample' } })
    expect(screen.getByRole('button', { name: en.form.create })).toBeEnabled()
  }
})

test.each(['tenant_admin', 'superadmin', 'platform_admin', 'platform_operator', 'platform_team', 'workspace_admin'])('quick deploy gives usable role advice to %s without a workspace role', async (role) => {
  await i18n.changeLanguage('en')
  login([role], role === 'superadmin' ? [] : ['synthetic-tenant'], [])
  requests = strictFetch({ 'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [] } })
  renderWithSession(<ConsoleFunctionsDataPage />, { route: '/console/functions/data' })
  await screen.findByText(dataCopy.listEmpty)
  const deploy = screen.getByRole('button', { name: dataCopy.deploy })
  expect(deploy).toBeDisabled()
  const notice = document.getElementById('functions-data-deploy-denied')!
  if (['superadmin', 'platform_admin', 'platform_operator'].includes(role)) {
    expect(within(notice).getByRole('link', { name: en.write.membersLink })).toHaveAttribute('href', '/console/members')
    expect(notice).toHaveTextContent('give an account belonging to this organization workspace_admin or workspace_developer')
  }
  if (role === 'platform_team') expect(within(notice).queryByRole('link', { name: en.write.membersLink })).toBeNull()
  expect(notice).toHaveTextContent(role === 'tenant_admin' ? en.write.adminRoleRequired : ['superadmin', 'platform_admin', 'platform_operator'].includes(role) ? en.write.platformRoleRequired : en.write.roleRequired)
})

test.each([true, false])('quick deploy shows source build permission before input: tester=%s', async (allowed) => {
  await i18n.changeLanguage('en')
  login(['workspace_developer'], ['synthetic-tenant'], ['synthetic-workspace'])
  requests = strictFetch({ 'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [], ...sourcePermissions(allowed) } })
  renderWithSession(<ConsoleFunctionsDataPage />, { route: '/console/functions/data' })
  await screen.findByText(dataCopy.listEmpty)
  const deploy = screen.getByRole('button', { name: dataCopy.deploy })
  if (allowed) expect(deploy).toBeEnabled()
  else {
    expect(deploy).toBeDisabled()
    expect(screen.getByText(en.write.sourceBuildNotAllowed)).toBeVisible()
    fireEvent.change(screen.getByLabelText(dataCopy.deploySpecLabel), { target: { value: '{"name":"other","runtime":"custom:1"}' } })
    expect(deploy).toBeEnabled()
  }
})

test.each(['tenant_admin', 'superadmin'])('registry gives role-appropriate deployment advice to %s', async role => {
  await i18n.changeLanguage('en')
  login([role], role === 'superadmin' ? [] : ['synthetic-tenant'], [])
  requests = strictFetch({ 'GET /v1/workspaces/synthetic-workspace/functions': { items: [] } })
  renderWithSession(<ConsoleFunctionRegistryPage />, { route: '/console/functions-registry' })
  await screen.findByText(registryCopy.empty)
  expect(screen.getByText(role === 'tenant_admin' ? en.write.adminRoleRequired : role === 'superadmin' ? en.write.platformRoleRequired : en.write.roleRequired)).toBeVisible()
})

test.each(['tenant_admin', 'superadmin', 'tenant_developer'])('quick deploy explains invocation workspace access for %s', async role => {
  await i18n.changeLanguage('en')
  login([role], role === 'superadmin' ? [] : ['synthetic-tenant'], [])
  requests = strictFetch({ 'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [] } })
  renderWithSession(<ConsoleFunctionsDataPage />, { route: '/console/functions/data' })
  await screen.findByText(dataCopy.listEmpty)
  const invoke = screen.getByRole('button', { name: dataCopy.invoke })
  expect(invoke).toBeDisabled()
  const notice = document.getElementById(invoke.getAttribute('aria-describedby')!)!
  const key = role === 'tenant_admin' ? 'adminRoleRequired' : role === 'superadmin' ? 'platformRoleRequired' : 'denied'
  expect(notice).toHaveTextContent(en.invoke[key])
  if (role !== 'tenant_developer') expect(within(notice).getByRole('link')).toHaveAttribute('href', '/console/members')
  else expect(within(notice).queryByRole('link')).toBeNull()
})

test.each(['tenant_admin', 'superadmin', 'tenant_developer'])('manage explains invocation workspace access for %s', async role => {
  await i18n.changeLanguage('en')
  login([role], role === 'superadmin' ? [] : ['synthetic-tenant'], [])
  const item = inventory({ limit: 50, used: 3, remaining: 47 }).actions[0]
  requests = strictFetch({
    [`GET ${inventoryPath}`]: inventory({ limit: 50, used: 3, remaining: 47 }),
    [`GET ${actionPath(1)}`]: item,
    'GET /v1/functions/workspaces/synthetic-workspace/secrets': { items: [], page: { size: 0 } },
    [`GET ${actionPath(1)}/versions?page[size]=50`]: versions3,
  })
  renderWithSession(<ConsoleFunctionsPage />, { route: '/console/functions' })
  await screen.findByRole('table', { name: en.inventory.caption })
  fireEvent.click(screen.getByRole('radio', { name: item.actionName }))
  await screen.findByTestId('functions-detail')
  fireEvent.click(await screen.findByRole('tab', { name: en.tabs.invoke }))
  const invoke = screen.getByRole('button', { name: en.invoke.action })
  expect(invoke).toBeDisabled()
  const notice = document.getElementById(invoke.getAttribute('aria-describedby')!)!
  const key = role === 'tenant_admin' ? 'adminRoleRequired' : role === 'superadmin' ? 'platformRoleRequired' : 'denied'
  expect(notice).toHaveTextContent(en.invoke[key])
  if (role !== 'tenant_developer') expect(within(notice).getByRole('link')).toHaveAttribute('href', '/console/members')
  else expect(within(notice).queryByRole('link')).toBeNull()
})

for (const language of ['en', 'es']) {
  for (const role of ['workspace_developer', 'workspace_viewer', 'tenant_admin']) {
    test(`${language} quick deploy shows workspace role guidance without tester guidance for ${role}`, async () => {
      await i18n.changeLanguage(language)
      const copy = (await import(`../src/locales/${language}/pages.console-functions-page.json`)).default
      const data = (await import(`../src/locales/${language}/pages.console-functions-data-page.json`)).default
      login([role], ['synthetic-tenant'], ['synthetic-workspace'])
      const allowed = role === 'workspace_developer'
      requests = strictFetch({ 'GET /v1/functions/workspaces/synthetic-workspace/actions': { items: [], ...sourcePermissions(allowed) } })
      renderWithSession(<ConsoleFunctionsDataPage />, { route: '/console/functions/data' })
      await screen.findByText(data.listEmpty)
      const deploy = screen.getByRole('button', { name: data.deploy })
      if (allowed) expect(deploy).toBeEnabled()
      else {
        expect(deploy).toBeDisabled()
        expect(document.getElementById('functions-data-deploy-denied')).toHaveTextContent(role === 'tenant_admin' ? copy.write.adminRoleRequired : copy.write.roleRequired)
      }
      expect(screen.queryByText(copy.write.sourceBuildNotAllowed)).toBeNull()
    })
    test(`${language} manage shows workspace role guidance without tester guidance for ${role}`, async () => {
      await i18n.changeLanguage(language)
      const copy = (await import(`../src/locales/${language}/pages.console-functions-page.json`)).default
      login([role], ['synthetic-tenant'], ['synthetic-workspace'])
      const allowed = role === 'workspace_developer'
      requests = strictFetch({ [`GET ${inventoryPath}`]: { ...inventory(), ...sourcePermissions(allowed) } })
      renderWithSession(<ConsoleFunctionsPage />, { route: '/console/functions' })
      await screen.findByRole('table', { name: copy.inventory.caption })
      const deploy = screen.getByRole('button', { name: copy.deploy })
      if (allowed) expect(deploy).toBeEnabled()
      else {
        expect(deploy).toBeDisabled()
        expect(document.getElementById('functions-manage-deploy-denied')).toHaveTextContent(role === 'tenant_admin' ? copy.write.adminRoleRequired : copy.write.roleRequired)
      }
      expect(screen.queryByText(copy.write.sourceBuildNotAllowed)).toBeNull()
    })
  }
}
