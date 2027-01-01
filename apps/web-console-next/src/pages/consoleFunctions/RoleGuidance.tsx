import { Link } from 'react-router-dom'
import { useSession } from '../../shell/session'
import { useCopy } from './copy'

export function RoleGuidance({ tenantId, action = 'write' }: { tenantId: string; action?: 'write' | 'invoke' }) {
  const { t } = useCopy()
  const principal = useSession()?.principal
  const roles = principal?.platformRoles ?? []
  const selfGrant = principal?.tenantIds?.includes(tenantId) && roles.some(role => ['tenant_owner', 'tenant_admin'].includes(role))
  const platformAccess = roles.some(role => ['superadmin', 'platform_admin', 'platform_operator'].includes(role))
  return <>{t(selfGrant ? `${action}.adminRoleRequired` : platformAccess ? `${action}.platformRoleRequired` : action === 'invoke' ? 'invoke.denied' : 'write.roleRequired')}{(selfGrant || platformAccess) && <> <Link to="/console/members">{t('write.membersLink')}</Link></>}</>
}
