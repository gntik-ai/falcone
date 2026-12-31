import { useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody, SimpleSelect } from '@gntik-ai/ui'
import { useConsoleContext } from '../../shell/context'
import { failureOf, giveWorkspaceAccess, removeWorkspaceAccess, type IamUser } from './api'
import { useCopy, focusRing } from './copy'
import { Action, Notice, failureKey } from './ui'

export function WorkspaceAccess({ user, tenantId, onChanged }: { user: IamUser; tenantId: string; onChanged: (message: string) => void }) {
  const { t } = useCopy(), context = useConsoleContext()
  const [mode, setMode] = useState<'grant' | 'remove' | null>(null)
  const [workspaceId, setWorkspaceId] = useState(user.workspaceId ?? '')
  const [role, setRole] = useState(user.workspaceRole ?? 'workspace_developer')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('')
  const lock = useRef(false), trigger = useRef<HTMLButtonElement>(null)
  function close() { setMode(null); requestAnimationFrame(() => trigger.current?.focus()) }
  async function submit() {
    if (lock.current) return
    lock.current = true; setBusy(true); setError(''); setSuccess('')
    try {
      if (mode === 'remove') await removeWorkspaceAccess(tenantId, user.userId)
      else await giveWorkspaceAccess(tenantId, user.userId, workspaceId, role)
      const savedWorkspaceId = mode === 'remove' ? user.workspaceId : workspaceId
      const savedRole = mode === 'remove' ? user.workspaceRole : role
      const workspace = context.workspaces.find(item => item.workspaceId === savedWorkspaceId)?.displayName ?? savedWorkspaceId ?? t('unknownWorkspace')
      const message = t(mode === 'remove' ? 'workspaceAccessRemovedNamed' : 'workspaceAccessSavedNamed', { user: user.username, workspace, role: savedRole ? t(`workspaceRoles.${savedRole}`) : t('unknownWorkspaceRole') }) + ' ' + t('sessionRefreshNotice')
      setSuccess(message); close(); onChanged(message)
    } catch (cause) { setError(t(failureKey(failureOf(cause), 'workspaceAccessFailure'))) }
    finally { lock.current = false; setBusy(false) }
  }
  return <div className="min-w-0 space-y-3">
    <Action disabled={busy} ref={trigger} aria-label={t('giveWorkspaceAccessNamed', { user: user.username })} onClick={() => { setError(''); setMode('grant'); setWorkspaceId(user.workspaceId ?? ''); setRole(user.workspaceRole ?? 'workspace_developer') }}>{t('giveWorkspaceAccess')}</Action>
    {(user.workspaceId || user.workspaceRole) && <Action disabled={busy} aria-label={t('removeWorkspaceAccessNamed', { user: user.username })} onClick={() => { setError(''); setMode('remove') }}>{t('removeWorkspaceAccess')}</Action>}
    {success && <p role="status">{success}</p>}
    <Dialog open={mode !== null} onOpenChange={open => { if (!open && !busy) close() }}>
      <DialogContent size="md" container={undefined} initialFocus={true} finalFocus={() => trigger.current?.isConnected ? trigger.current : true} className="min-w-0 wrap-anywhere">
        <DialogHeader><DialogTitle>{t(mode === 'remove' ? 'removeWorkspaceAccess' : 'giveWorkspaceAccess')}</DialogTitle><DialogDescription>{t('sessionRefreshNotice')}</DialogDescription></DialogHeader>
        <DialogBody>{mode && <form aria-label={t(mode === 'remove' ? 'removeWorkspaceAccess' : 'giveWorkspaceAccess')} onSubmit={event => { event.preventDefault(); void submit() }} className="space-y-3">
      {mode === 'remove' ? <p>{t('removeWorkspaceAccessConfirm', { user: user.username })}</p> : <>
        <SimpleSelect label={t('workspace')} value={workspaceId} onValueChange={value => setWorkspaceId(value ?? '')} items={context.workspaces.filter(workspace => workspace.tenantId === tenantId).map(workspace => ({ value: workspace.workspaceId, label: workspace.displayName }))} disabled={busy || Boolean(user.workspaceId)} size="md" placeholder={t('selectWorkspace')} clearable={false} clearLabel={t('clear')} onClear={undefined} loadOptions={undefined} loadingText={t('loading')} errorText={t('optionsFailure')} emptyText={t('empty')} className={focusRing} />
        <SimpleSelect label={t('workspaceRole')} value={role} onValueChange={value => setRole(value ?? '')} items={['workspace_viewer', 'workspace_developer', 'workspace_admin'].map(value => ({ value, label: t(`workspaceRoles.${value}`) }))} disabled={busy} size="md" placeholder={t('selectRole')} clearable={false} clearLabel={t('clear')} onClear={undefined} loadOptions={undefined} loadingText={t('loading')} errorText={t('optionsFailure')} emptyText={t('empty')} className={focusRing} />
      </>}
      {error && <Notice message={error} />}
      <Action type="submit" disabled={busy || (mode === 'grant' && !workspaceId)} loading={busy}>{t(mode === 'remove' ? 'confirmRemoval' : 'saveWorkspaceAccess')}</Action>
      <Action disabled={busy} onClick={close}>{t('cancel')}</Action>
    </form>}</DialogBody>
      </DialogContent>
    </Dialog>
  </div>
}
