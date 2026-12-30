import { expect, test } from 'vitest'
import { appRoutes } from '../src/router'
import { fullPaths } from './legacy-routes'

// Every console address written in the source must have the shape of a declared route (issue #2255).
const sources = import.meta.glob<string>(['../src/**/*.{ts,tsx}', '!../src/**/fixtures/**'], { query: '?raw', import: 'default', eager: true })
const internalLink = /(['"`])(\/(?:console|admin|login|signup|password-recovery|invitations)(?:[/?#](?:\$\{[^}]*\}|(?!\1)[^\s$])*)?)\1/g

const segments = (path: string) => path.split(/[?#]/)[0].split('/').filter(Boolean)
const routes = Array.from(fullPaths(appRoutes)).filter((path) => !path.endsWith('*')).map(segments)
// `:name` is a route parameter or an interpolated value in a link; an interpolation may stand for any segment.
function resolves(link: string) {
  const wanted = segments(link.replace(/\$\{[^}]*\}/g, ':value'))
  return routes.some((route) => route.length === wanted.length &&
    route.every((segment, index) => segment.startsWith(':') || wanted[index] === ':value' || segment === wanted[index]))
}

test('a link to an undeclared address is rejected', () => {
  expect(resolves('/console/workspaces/${workspaceId}/provisioning')).toBe(false)
  expect(resolves('/console/workspaces/${workspaceId}/realtime')).toBe(true)
})

test('every internal link in the console resolves to a declared route', () => {
  const links = Object.entries(sources).flatMap(([file, source]) =>
    Array.from(source.matchAll(internalLink), (match) => ({ file, link: match[2] })))
  expect(links.map(({ link }) => link)).toContain('/console/database')
  expect(links.filter(({ link }) => !resolves(link))).toEqual([])
})
