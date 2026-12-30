import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@gntik-ai/ui'
import { publishedFlowNames } from '../consoleFlows/deleteFailure'
import { DeleteDialog } from '../deleteResource/DeleteDialog'
import { deleteFlow, type FlowSummary } from './api'

// Row action and confirmation for deleting one flow; kept apart from the page's run dialog.
export function DeleteFlow({ workspaceId, flow, onDeleted, onStale, fallbackFocus }: {
  workspaceId: string; flow: FlowSummary; onDeleted: () => void; onStale: () => void; fallbackFocus: () => HTMLElement | null
}) {
  const { t } = useTranslation('pages.console-flows-page')
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const name = flow.name?.trim() || flow.flowId
  return <>
    <Button ref={trigger} type="button" variant="destructive" size="sm" loading={false} disabled={false} iconOnly={false} icon={undefined} trailingIcon={undefined}
      className="w-full whitespace-normal focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:w-auto" aria-label={t('deleteNamed', { name })} onClick={() => setOpen(true)}>{t('delete')}</Button>
    {open && <DeleteDialog name={name}
      copy={{ title: t('deleteTitle', { name }), impact: t('deleteImpact'), typedName: t('deleteTypedName', { name }), cancel: t('cancel'), confirm: t('delete'), pending: t('deleting') }}
      onDelete={() => deleteFlow(workspaceId, flow.flowId)}
      errorMessage={(failure) => failure.code === 'FLOW_IN_USE' ? t('deleteInUse', { users: publishedFlowNames(failure) }) : t(failure.code === 'FLOW_HAS_ACTIVE_EXECUTIONS' ? 'deleteActive' : failure.status === 403 ? 'deleteForbidden' : failure.status === 404 ? 'deleteMissing' : 'deleteError')}
      onDeleted={() => { setOpen(false); onDeleted() }}
      onClose={(stale) => { setOpen(false); if (stale) onStale() }}
      finalFocus={() => trigger.current?.isConnected ? trigger.current : fallbackFocus()} />}
  </>
}
