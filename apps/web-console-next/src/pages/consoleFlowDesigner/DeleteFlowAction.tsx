import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { publishedFlowNames } from '../consoleFlows/deleteFailure'
import { DeleteDialog } from '../deleteResource/DeleteDialog'
import { usePermissions } from '../../shell/permissions'
import { deleteFlow } from './api'
import { DesignerButton as Button } from './controls'
import { useCopy } from './copy'

export function DeleteFlowAction({ workspaceId, flowId, flowName, disabled }: { workspaceId: string; flowId: string; flowName: string; disabled: boolean }) {
  const { t } = useCopy()
  const { can } = usePermissions()
  const navigate = useNavigate()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const name = flowName.trim() || flowId
  if (!can('workspace.write')) return null
  return <>
    <Button ref={trigger} variant="destructive" disabled={disabled} aria-label={t('deleteNamed', { name })} onClick={() => setOpen(true)}>{t('delete')}</Button>
    {open && <DeleteDialog name={name}
      copy={{ title: t('deleteTitle', { name }), impact: t('deleteImpact'), typedName: t('deleteTypedName', { name }), cancel: t('deleteCancel'), confirm: t('delete'), pending: t('deleting') }}
      onDelete={() => deleteFlow(workspaceId, flowId)}
      errorMessage={(failure) => failure.code === 'FLOW_IN_USE' ? t('deleteInUse', { users: publishedFlowNames(failure) }) : t(failure.code === 'FLOW_HAS_ACTIVE_EXECUTIONS' ? 'deleteActive' : failure.status === 403 ? 'deleteForbidden' : failure.status === 404 ? 'deleteMissing' : 'deleteError')}
      onDeleted={() => navigate('/console/flows')}
      onClose={(stale) => { setOpen(false); if (stale) navigate('/console/flows') }}
      finalFocus={() => trigger.current} />}
  </>
}
