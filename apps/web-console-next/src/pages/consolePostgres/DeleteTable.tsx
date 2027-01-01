import { useRef, useState } from 'react'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import { DeleteDialog } from '../deleteResource/DeleteDialog'
import { Action } from './States'
import { useCopy } from './copy'

// Row action and confirmation for deleting one table.
export function DeleteTable({ path, name, onRemoved, fallbackFocus }: { path: string; name: string; onRemoved: () => void; fallbackFocus: () => HTMLElement | null }) {
  const { t } = useCopy()
  const opener = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  return <>
    <Action variant="destructive" aria-label={t('deleteTableNamed', { name })} onClick={(event) => { opener.current = event.currentTarget; setOpen(true) }}>{t('delete')}</Action>
    {open && <DeleteDialog name={name}
      copy={{ title: t('deleteTableTitle', { name }), impact: t('deleteTableImpact'), typedName: t('deleteTableTypedName', { name }), cancel: t('cancel'), confirm: t('delete'), pending: t('deleting') }}
      onDelete={() => requestConsoleSessionJson(path, { method: 'DELETE' })}
      errorMessage={(failure) => t(failure.status === 409 ? 'deleteTableInUse' : failure.status === 403 ? 'deleteTableForbidden' : failure.status === 404 ? 'deleteTableMissing' : 'deleteTableError')}
      onDeleted={() => { setOpen(false); onRemoved() }}
      onClose={(stale) => { setOpen(false); if (stale) onRemoved() }}
      finalFocus={() => opener.current?.isConnected ? opener.current : (fallbackFocus() ?? true)} />}
  </>
}
