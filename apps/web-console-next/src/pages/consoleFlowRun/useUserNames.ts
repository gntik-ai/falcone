import { useEffect, useState } from 'react'
import { useConsoleContext } from '../../shell/context'
import { listUsers } from '../consoleMembers/api'

const none: ReadonlyMap<string, string> = new Map()

// User names by id, read as the Members page reads them. A caller who may not list the users of
// the organization gets none, and the view keeps the ids.
export function useUserNames(needed: boolean): ReadonlyMap<string, string> {
  const { tenants, activeTenantId } = useConsoleContext()
  const realm = tenants?.find((tenant) => tenant.tenantId === activeTenantId)?.identityContext?.consoleUserRealm
  const [loaded, setLoaded] = useState<{ realm: string; names: ReadonlyMap<string, string> } | null>(null)
  useEffect(() => {
    if (!needed || !realm) return
    const controller = new AbortController()
    listUsers(realm, controller.signal)
      .then((users) => { if (!controller.signal.aborted) setLoaded({ realm, names: new Map(users.map((user) => [user.userId, user.username])) }) })
      .catch(() => { /* Unreadable: the ids stay. */ })
    return () => controller.abort()
  }, [needed, realm])
  return loaded && loaded.realm === realm ? loaded.names : none
}
