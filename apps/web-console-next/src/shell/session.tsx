import { createContext, useContext, useEffect, useState, useRef, type ReactNode } from 'react'
import { Navigate, useHref, useLocation } from 'react-router-dom'
import {
  clearConsoleShellSession, ensureConsoleSession, readConsoleShellSession, storeProtectedRouteIntent,
  subscribeConsoleSessionInvalidated, type ConsoleShellSession
} from '@in-falcone/console-api/session'
import { terminateConsoleLoginSession } from '@in-falcone/console-api/auth'
import { rememberLoginOrganization, sessionOrganization } from './organization'
import { consoleAuthConfig } from '@in-falcone/console-api/config'
import { StatusPage } from '../StatusPage'

const SessionContext = createContext<ConsoleShellSession | null>(null)
export const SessionProvider = SessionContext.Provider
export const useSession = () => useContext(SessionContext)

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const location = useLocation()
  const routeIntent = useHref(location)
  const [initialOrganization] = useState(() => {
    try { return sessionOrganization(readConsoleShellSession()) } catch { return '' }
  })
  const organization = useRef(initialOrganization)
  const [session, setSession] = useState<ConsoleShellSession | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    const unsubscribe = subscribeConsoleSessionInvalidated(() => {
      if (active) { setSession(null); setLoading(false) }
    })
    void ensureConsoleSession().then((next) => {
      if (active) {
        if (next) organization.current = sessionOrganization(next)
        setSession(next); setLoading(false)
      }
    }).catch(() => {
      if (active) { setSession(null); setLoading(false) }
    })
    return () => { active = false; unsubscribe() }
  }, [routeIntent])
  useEffect(() => {
    if (!loading && !session) {
      storeProtectedRouteIntent(routeIntent)
      if (organization.current) rememberLoginOrganization(organization.current)
    }
  }, [loading, session, routeIntent])
  if (loading) return <StatusPage state="loading" />
  if (!session) return <Navigate to={consoleAuthConfig.loginPath} replace />
  return <SessionProvider value={session}>{children}</SessionProvider>
}

export async function signOut(session: ConsoleShellSession) {
  // Authenticated requests can rotate the shared snapshot after the shell mounts.
  const current = readConsoleShellSession() ?? session
  try {
    await terminateConsoleLoginSession(current.sessionId, current.tokenSet?.accessToken ?? '', current.tokenSet?.refreshToken ?? '', current.tenantId)
  } finally {
    rememberLoginOrganization(sessionOrganization(current))
    clearConsoleShellSession()
  }
}
