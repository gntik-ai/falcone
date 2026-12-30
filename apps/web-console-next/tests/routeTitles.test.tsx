import { act, render, cleanup } from '@testing-library/react'
import { MemoryRouter, type RouteObject } from 'react-router-dom'
import { expect, test } from 'vitest'
import { appRoutes } from '../src/router'
import { RouteDocumentTitle } from '../src/shell/RouteDocumentTitle'
import i18n from '../src/i18n'
import en from '../src/locales/en/common.json'
import es from '../src/locales/es/common.json'

function destinations(routes: RouteObject[], parent = ''): Array<{ path: string; key: string }> {
  return routes.flatMap((route) => {
    const path = route.path?.startsWith('/') ? route.path : `${parent}/${route.path ?? ''}`.replace(/\/+/g, '/')
    const children = route.children ? destinations(route.children, path) : []
    const ownsDestination = !route.children || (route.path && !route.children.some((child) => child.index || child.path === ''))
    return [...(ownsDestination ? [{ path: path.replace(/:[^/]+/g, 'example').replace(/\*/g, 'missing'), key: route.handle?.titleKey }] : []), ...children]
  })
}

test.each(['en', 'es'] as const)('every real route has a distinct translated document title in %s', async (locale) => {
  await i18n.changeLanguage(locale)
  const copy = locale === 'en' ? en : es
  const titles = new Set<string>()
  for (const { path, key } of destinations(appRoutes)) {
    const label = copy.routeTitles[key as keyof typeof copy.routeTitles]
    expect(label, path).toBeTruthy()
    expect(titles.has(label), path).toBe(false)
    titles.add(label)
    render(<MemoryRouter initialEntries={[path]}><RouteDocumentTitle routes={appRoutes} /></MemoryRouter>)
    expect(document.title, path).toBe(`${label} | Falcone`)
    cleanup()
  }
})

test('the central title owner follows locale changes without page effects', async () => {
  await i18n.changeLanguage('en')
  render(<MemoryRouter initialEntries={['/console/members']}><RouteDocumentTitle routes={appRoutes} /></MemoryRouter>)
  expect(document.title).toBe('Members | Falcone')
  await act(async () => { await i18n.changeLanguage('es') })
  expect(document.title).toBe('Miembros | Falcone')
})

test('flow breadcrumbs use a resolved name and retain a loading fallback', async () => {
  const { buildBreadcrumbs } = await import('../src/shell/breadcrumbs')
  await i18n.changeLanguage('en')
  const t = i18n.getFixedT('en', 'common')
  expect(buildBreadcrumbs('/console/flows/flow-id/runs', t, 'Daily reconciliation')[2].label).toBe('Daily reconciliation')
  expect(buildBreadcrumbs('/console/flows/flow-id/runs', t)[2].label).toBe('Flow flow-id')
})
