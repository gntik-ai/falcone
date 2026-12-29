import { StrictMode } from 'react'
import { screen, waitFor } from '@testing-library/react'
import { expect, test } from 'vitest'
import { ConsoleContextProvider, useConsoleContext } from '../src/shell/context'
import { login, renderWithSession, strictFetch, tenantUrl, workspaceUrl } from './shell-support'

function Probe() {
  const c = useConsoleContext()
  return <><output>{String(c.activeTenantId)}</output>{c.tenants.map((t) => <button key={t.tenantId} onClick={() => c.selectTenant(t.tenantId)}>{t.tenantId}</button>)}</>
}
test('a tenant picked before pending effects run is not overwritten by them', async () => {
  strictFetch({ [`GET ${tenantUrl}`]: { items: [{ tenantId: 't1' }, { tenantId: 't2' }], page: { after: null } }, [`GET ${workspaceUrl('t2')}`]: () => new Promise<Response>(() => {}) })
  login(['platform_operator'])
  const clicked = new Promise<void>((done) => {
    const o = new MutationObserver(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent === 't2'); if (b) { o.disconnect(); b.click(); done() } })
    o.observe(document.body, { childList: true, subtree: true })
  })
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  env.IS_REACT_ACT_ENVIRONMENT = false
  renderWithSession(<StrictMode><ConsoleContextProvider><Probe /></ConsoleContextProvider></StrictMode>)
  await clicked
  await new Promise((r) => setTimeout(r, 100))
  env.IS_REACT_ACT_ENVIRONMENT = true
  expect(screen.getByRole('status').textContent).toBe('t2')
})
