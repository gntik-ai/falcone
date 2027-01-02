import type { ReactNode } from 'react'
import { EmptyState } from '@gntik-ai/ui'
import { useTranslation } from 'react-i18next'
import { hasConsoleWorkspaceRole } from '@in-falcone/console-api/permissions'
import { useSession } from './session'
import { useConsoleContext } from './context'
import i18n from '../i18n'
import en from '../locales/en/workspace-access.json'
import es from '../locales/es/workspace-access.json'

i18n.addResourceBundle('en', 'workspace-access', en)
i18n.addResourceBundle('es', 'workspace-access', es)

export function useMissingWorkspaceRole(workspaceId?: string | null) {
  const session = useSession()
  const activeWorkspaceId = useConsoleContext({ optional: true })?.activeWorkspaceId
  const targetWorkspaceId = workspaceId ?? activeWorkspaceId
  return Boolean(session && targetWorkspaceId && !hasConsoleWorkspaceRole(session.principal?.platformRoles ?? [], session.principal?.workspaceIds ?? [], targetWorkspaceId))
}

export function WorkspaceAccessState() {
  const { t } = useTranslation('workspace-access')
  return <EmptyState title={t('title')} description={t('description')} titleAs="h2" icon={undefined} size="md" bordered={false} primaryAction={null} secondaryAction={null} />
}

export function isWorkspaceAccessRefusal(failure: { status?: number } | null | undefined) {
  return failure?.status === 403 || failure?.status === 404
}

/** Normalize refused workspace reads while preserving operational failures and retry actions. */
export function WorkspaceFailureState({ failure, workspaceId, children }: { workspaceId?: string | null; failure?: { status?: number } | null; children: ReactNode }) {
  const missingRole = useMissingWorkspaceRole(workspaceId)
  return missingRole && isWorkspaceAccessRefusal(failure) ? <WorkspaceAccessState /> : children
}

/** For editors that wait for user input before issuing their first workspace request. */
export function WorkspaceRoleGate({ children }: { children: ReactNode }) {
  const missingRole = useMissingWorkspaceRole()
  const { error } = useConsoleContext()
  return missingRole && (!error || isWorkspaceAccessRefusal(error)) ? <WorkspaceAccessState /> : children
}

export function PermissionRefusalState() {
  const { t } = useTranslation('workspace-access')
  return <EmptyState title={t('title')} description={t('permissionRefused')} titleAs="h2" icon={undefined} size="md" bordered={false} primaryAction={null} secondaryAction={null} />
}
