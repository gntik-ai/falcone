import { useEffect } from 'react'
import { matchRoutes, useLocation, type RouteObject } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

export function withRouteTitles(routes: RouteObject[], parent = ''): RouteObject[] {
  return routes.map((route) => {
    const path = route.path?.startsWith('/') ? route.path : `${parent}/${route.path ?? ''}`.replace(/\/+/g, '/')
    const titlePath = route.index ? `${path.replace(/\/$/, '')}/index` : path
    const titleKey = titlePath.replace(/\*/g, 'not_found').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'welcome'
    return { ...route, handle: { ...route.handle, titleKey }, ...(route.children ? { children: withRouteTitles(route.children, path) } : {}) } as RouteObject
  })
}

export function RouteDocumentTitle({ routes }: { routes: RouteObject[] }) {
  const location = useLocation()
  const { t } = useTranslation('common')
  const key = matchRoutes(routes, location)?.at(-1)?.route.handle?.titleKey
  const title = `${t(`routeTitles.${key}`)} | Falcone`
  useEffect(() => {
    const previous = document.title
    document.title = title
    return () => { document.title = previous }
  }, [title])
  return null
}
