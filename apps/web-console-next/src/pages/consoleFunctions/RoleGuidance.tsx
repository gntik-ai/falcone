import { Link } from 'react-router-dom'
import { useSession } from '../../shell/session'
import { useCopy } from './copy'

export function RoleGuidance({ tenantId }: { tenantId: string }) {
  const { t } = useCopy()
  const principal = useSession()?.principal
  const roles = principal?.platformRoles ?? []
  const selfGrant = principal?.tenantIds?.includes(tenantId) && roles.some(role => ['tenant_owner', 'tenant_admin'].includes(role))
  const platformAccess = roles.some(role => ['superadmin', 'platform_admin', 'platform_operator'].includes(role))
  return <>{t(selfGrant ? 'write.adminRoleRequired' : platformAccess ? 'write.platformRoleRequired' : 'write.roleRequired')}{(selfGrant || platformAccess) && <> <Link to="/console/members">{t('write.membersLink')}</Link></>}</>
}
