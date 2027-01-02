import { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo, type ReactNode } from 'react'
import { listAccessibleTenants, listAccessibleWorkspaces } from '@in-falcone/console-api/loaders'
import type { Tenant, Workspace } from '@in-falcone/console-api/clients'
import { useSession } from './session'
import { CapabilitiesProvider } from './capabilities'

// Keep the legacy snapshot as a default; an existing tab owns its selection.
const contextKey = 'in-falcone.console-active-context'
interface Snapshot { userId: string; tenantId: string | null; workspaceId: string | null; updatedAt: string }
function readSelection(userId: string): Snapshot | null {
  let storage: Storage | undefined
  try {
    storage = sessionStorage
    let raw = storage.getItem(contextKey)
    if (raw === null) { storage = localStorage; raw = storage.getItem(contextKey) }
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Snapshot>
    if (typeof parsed.userId !== 'string' || typeof parsed.updatedAt !== 'string' ||
      (parsed.tenantId !== null && typeof parsed.tenantId !== 'string') ||
      (parsed.workspaceId !== null && typeof parsed.workspaceId !== 'string')) {
      storage.removeItem(contextKey)
      return null
    }
    return parsed.userId === userId ? parsed as Snapshot : null
  } catch {
    try { storage?.removeItem(contextKey) } catch { /* Storage disabled. */ }
    return null
  }
}
function persist(userId: string, tenantId: string | null, workspaceId: string | null) {
  try {
    if (!userId) sessionStorage.removeItem(contextKey)
    else {
      const snapshot = JSON.stringify({ userId, tenantId, workspaceId, updatedAt: new Date().toISOString() } satisfies Snapshot)
      sessionStorage.setItem(contextKey, snapshot)
      try { localStorage.setItem(contextKey, snapshot) } catch { /* New-tab default unavailable. */ }
    }
  } catch { /* Storage disabled. Selection remains available for this page. */ }
}
function contextError(cause: unknown): { status?: number } {
  const status = cause && typeof cause === 'object' && 'status' in cause ? cause.status : undefined
  return { status: typeof status === 'number' ? status : undefined }
}
const normalizeId = (id?: string | null) => id?.trim() || null
interface ContextValue {
  tenants: Tenant[]; workspaces: Workspace[]; activeTenantId: string | null; activeWorkspaceId: string | null
  loading: boolean; error: { status?: number } | null
  selectTenant: (id: string | null) => void; selectWorkspace: (id: string | null) => void
  // Optional in the interface for existing structural consumers; the provider always supplies these.
  reloadTenants?: () => Promise<void>
  reloadWorkspaces?: () => Promise<void>
  tenantsPageInfo?: { after?: string | null } | null
  tenantsRequestId?: string | null
  tenantsError?: { status?: number } | null
}
const Context = createContext<ContextValue | null>(null)
export function useConsoleContext(options: { optional: true }): ContextValue | null
export function useConsoleContext(): ContextValue
export function useConsoleContext(options?: { optional: true }) {
  const value = useContext(Context)
  if (!value && !options?.optional) throw new Error('ConsoleContextProvider required')
  return value
}
export function ConsoleContextProvider({ children, routeWorkspaceId }: { children: ReactNode; routeWorkspaceId?: string | null }) {
  const session = useSession()!
  const userId = session.principal?.userId?.trim() || ''
  // Storage seeds this user's context; live switches are represented by selection.
  const stored = useMemo(() => readSelection(userId), [userId])
  const routeId = normalizeId(routeWorkspaceId)
  const tenantRequest = useRef<{ session: typeof session; promise: ReturnType<typeof listAccessibleTenants> } | null>(null)
  const [tenants, setTenants] = useState<Tenant[] | null>(null)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [activeTenantId, setTenant] = useState<string | null>(null)
  const [activeWorkspaceId, setWorkspace] = useState<string | null>(null)
  const pickedWorkspace = useRef<{ tenantId: string | null; workspaceId: string | null } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ status?: number } | null>(null)
  const [selection, setSelection] = useState<{ tenantId: string | null; route: string | null } | null>(null)

  const latestSelection = useRef(selection)

  const [tenantsPageInfo, setTenantsPageInfo] = useState<ContextValue['tenantsPageInfo']>(null)
  const [tenantsRequestId, setTenantsRequestId] = useState<string | null>(null)
  const [tenantsError, setTenantsError] = useState<ContextValue['tenantsError']>(null)
  const [tenantsReloading, setTenantsReloading] = useState(false)
  const tenantToken = useRef(0)
  const tenantFailure = useRef<ContextValue['error']>(null)
  const options = useCallback(() => {
    const roles = session.principal?.platformRoles ?? []
    const platform = roles.some((role) => ['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'platform_team'].includes(role))
    return { isTenantOperator: !platform, ownTenantIds: Array.from(new Set(session.principal?.tenantIds?.filter(Boolean) ?? [])) }
  }, [session])
  const acceptTenants = useCallback((result: Awaited<ReturnType<typeof listAccessibleTenants>>) => {
    const ownTenantIds = options().ownTenantIds
    setTenants(result.items.filter((tenant) => !ownTenantIds.length || ownTenantIds.includes(tenant.tenantId)))
    setTenantsPageInfo(result.page ?? null); setTenantsRequestId(null); setTenantsError(null)
    const previousFailure = tenantFailure.current
    if (previousFailure) setError(null)
    tenantFailure.current = null
  }, [options])
  const rejectTenants = useCallback((cause: unknown) => {
    const failure = contextError(cause)
    tenantFailure.current = failure
    setTenantsError(failure)
    const requestId = cause && typeof cause === 'object' && 'requestId' in cause ? cause.requestId : null
    setTenantsRequestId(typeof requestId === 'string' ? requestId : null)
    setTenantsPageInfo(null)
    setError(contextError(cause)); setTenants([]); setLoading(false)
  }, [])
  const reloadTenants = useCallback(async () => {
    const token = ++tenantToken.current
    setLoading(true); setTenantsReloading(true)
    try {
      const result = await listAccessibleTenants(options())
      if (token === tenantToken.current) acceptTenants(result)
    } catch (cause) { if (token === tenantToken.current) rejectTenants(cause) }
    finally { if (token === tenantToken.current) setTenantsReloading(false) }
  }, [options, acceptTenants, rejectTenants])

  useEffect(() => {
    let cancelled = false
    const token = ++tenantToken.current
    // This bootstrap owns tenant loading now; a superseded reload cannot clear its own flag.
    setTenantsReloading(false)
    if (!userId) { setTenants([]); setLoading(false); return }
    // StrictMode replays effects in development; keep one bootstrap request per session.
    if (tenantRequest.current?.session !== session) {
      tenantRequest.current = { session, promise: listAccessibleTenants(options()) }
    }
    void tenantRequest.current.promise.then((result) => {
      if (!cancelled && token === tenantToken.current) acceptTenants(result)
    }).catch((cause: unknown) => { if (!cancelled && token === tenantToken.current) rejectTenants(cause) })
    return () => { cancelled = true; tenantToken.current++ }
  }, [session, userId, options, acceptTenants, rejectTenants])

  const workspaceToken = useRef(0)
  const resolveWorkspaces = useCallback(async () => {
    if (!tenants || !userId) return
    // A click can precede this render's pending effect; that effect must not undo the newer selection.
    if (selection !== latestSelection.current) return
    const token = ++workspaceToken.current
    const selectableTenants = tenants.filter((tenant) => tenant.state !== 'deleted')
    const load = async (tenantId: string) => {
      const result = await listAccessibleWorkspaces(tenantId)
      return result.items.filter((workspace) => workspace.canOpen !== false)
    }
    async function resolve() {
      setLoading(true)
      try {
        let tenantId: string | null = null
        let workspaceId: string | null = null
        let options: Workspace[] = []
        // A route change overrides storage; a deliberate tenant switch clears that override.
        if (routeId && selection?.route !== routeId) {
          for (const tenant of selectableTenants) {
            const candidates = await load(tenant.tenantId)
            if (token !== workspaceToken.current) return
            if (candidates.some((workspace) => workspace.workspaceId === routeId)) {
              tenantId = tenant.tenantId; workspaceId = routeId; options = candidates; break
            }
            // A denied direct link keeps the accessible menu in the current tenant.
            if (tenant.tenantId === stored?.tenantId || selectableTenants.length === 1) {
              tenantId = tenant.tenantId; options = candidates
            }
          }
        } else {
          const preferredTenant = selection ? selection.tenantId : stored?.tenantId
          tenantId = selectableTenants.some((tenant) => tenant.tenantId === preferredTenant) ? preferredTenant! : selectableTenants.length === 1 ? selectableTenants[0].tenantId : null
          if (tenantId) {
            options = await load(tenantId)
            const preferredWorkspace = pickedWorkspace.current?.tenantId === tenantId ? pickedWorkspace.current.workspaceId
              : !selection && stored?.tenantId === tenantId ? stored.workspaceId : null
            workspaceId = options.some((workspace) => workspace.workspaceId === preferredWorkspace) ? preferredWorkspace
              : options.length === 1 ? options[0].workspaceId : null
          }
        }
        if (token !== workspaceToken.current) return
        // A refused route has no active workspace, but must not erase a still-accessible selection.
        const preferredWorkspace = pickedWorkspace.current?.tenantId === tenantId ? pickedWorkspace.current.workspaceId
          : stored?.tenantId === tenantId ? stored.workspaceId : null
        const rememberedWorkspaceId = routeId && !workspaceId && selection?.route !== routeId
          && options.some((workspace) => workspace.workspaceId === preferredWorkspace) ? preferredWorkspace : workspaceId
        pickedWorkspace.current = { tenantId, workspaceId: rememberedWorkspaceId }
        setTenant(tenantId); setWorkspace(workspaceId); setWorkspaces(options)
        persist(userId, tenantId, rememberedWorkspaceId)
      } catch (cause) {
        if (token === workspaceToken.current) { setWorkspace(null); setWorkspaces([]); setError(contextError(cause)); tenantFailure.current = null }
      } finally { if (token === workspaceToken.current) setLoading(false) }
    }
    await resolve()
  }, [tenants, userId, session, routeId, selection, stored])
  useEffect(() => {
    void resolveWorkspaces()
    return () => { workspaceToken.current++ }
  }, [resolveWorkspaces])
  const reloadWorkspaces = useCallback(async () => {
    setError(null)
    await resolveWorkspaces()
  }, [resolveWorkspaces])

  function selectTenant(id: string | null) {
    const tenantId = normalizeId(id)
    if (tenantId && !tenants?.some((tenant) => tenant.tenantId === tenantId && tenant.state !== 'deleted')) return
    if (tenantId === activeTenantId) return
    pickedWorkspace.current = { tenantId, workspaceId: null }
    setTenant(tenantId); setWorkspace(null); setWorkspaces([]); setError(null)
    persist(userId, tenantId, null)
    latestSelection.current = { tenantId, route: routeId }
    setSelection(latestSelection.current)
  }
  function selectWorkspace(id: string | null) {
    const workspaceId = normalizeId(id)
    if (workspaceId && !workspaces.some((workspace) => workspace.workspaceId === workspaceId)) return
    pickedWorkspace.current = { tenantId: activeTenantId, workspaceId }
    setWorkspace(workspaceId); persist(userId, activeTenantId, workspaceId)
  }
  return <Context.Provider value={{ tenants: tenants ?? [], workspaces, activeTenantId, activeWorkspaceId, loading: loading || tenantsReloading, error, selectTenant, selectWorkspace, reloadTenants, reloadWorkspaces, tenantsPageInfo, tenantsRequestId, tenantsError }}><CapabilitiesProvider>{children}</CapabilitiesProvider></Context.Provider>
}
