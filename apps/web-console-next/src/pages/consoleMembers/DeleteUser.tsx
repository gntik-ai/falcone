import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Field, FieldLabel, Input, Text } from '@gntik-ai/ui'
import { deleteUser, failureOf, previewUserDeletion, type DeletionPreview, type Failure, type IamUser } from './api'
import { useCopy, focusRing } from './copy'
import { Action, Notice, failureKey } from './ui'

const REFUSALS = ['USER_DELETE_SELF', 'LAST_TENANT_ADMIN']

function ServiceAccounts({ preview }: { preview: DeletionPreview }) {
  const { t } = useCopy()
  return <div className="space-y-2">
    <p>{t(preview.serviceAccounts.length ? 'deletion.serviceAccounts' : 'deletion.noServiceAccounts')}</p>
    {preview.serviceAccounts.length > 0 && <ul className="list-disc pl-5">{preview.serviceAccounts.map(account => <li key={account.serviceAccountId}>{t('deletion.serviceAccount', { name: account.name, workspace: account.workspaceName })}</li>)}</ul>}
    <p>{t('deletion.apiKeys')}</p>
    <p className="flex flex-wrap gap-x-4 gap-y-2">
      <Link className={`underline ${focusRing}`} to="/console/service-accounts">{t('deletion.serviceAccountsLink')}</Link>
      <Link className={`underline ${focusRing}`} to="/console/postgres/data">{t('deletion.apiKeysLink')}</Link>
    </p>
  </div>
}

interface DialogProps {
  user: IamUser; realmId: string
  onClose: (stale: boolean) => void
  onDeleted: (preview: DeletionPreview) => void
  finalFocus: () => HTMLElement | boolean | null
}

// Says what goes and what stays before anything is removed; the user name typed exactly confirms.
export function DeleteUserDialog({ user, realmId, onClose, onDeleted, finalFocus }: DialogProps) {
  const { t } = useCopy()
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const inFlight = useRef(false)
  const [preview, setPreview] = useState<DeletionPreview | null>(null)
  const [loadFailure, setLoadFailure] = useState<Failure | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setLoadFailure(null)
    previewUserDeletion(realmId, user.userId, controller.signal).then(setPreview, cause => { if (!controller.signal.aborted) setLoadFailure(failureOf(cause)) })
    return () => controller.abort()
  }, [realmId, user.userId, attempt])
  const refusal = failure?.code && REFUSALS.includes(failure.code) ? failure.code : preview?.refusal ?? null
  const exact = typed === user.username
  const blocked = !preview || Boolean(refusal)
  async function send() {
    if (!preview || blocked || !exact || inFlight.current) return
    inFlight.current = true; setPending(true); setFailure(null)
    try {
      await deleteUser(realmId, user.userId)
      onDeleted(preview)
    } catch (cause) {
      setFailure(failureOf(cause))
    } finally { inFlight.current = false; setPending(false) }
  }
  return <AlertDialog open={true} onOpenChange={(next, event) => { if (!next) { if (inFlight.current) event.cancel(); else onClose(failure?.status === 404) } }}>
    <AlertDialogContent size="md" aria-modal="true" container={undefined} initialFocus={() => input.current ?? true} finalFocus={finalFocus} className="max-h-[90dvh] min-w-0 overflow-y-auto wrap-anywhere" data-testid="delete-user-dialog">
      <AlertDialogHeader tone="destructive" icon={undefined}>
        <AlertDialogTitle>{t('deletion.title', { user: user.username })}</AlertDialogTitle>
        <AlertDialogDescription>{t('deletion.goes')}</AlertDialogDescription>
      </AlertDialogHeader>
      <form className="mt-4 min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); void send() }}>
        {loadFailure ? <div role="alert" className="space-y-2"><p>{t(failureKey(loadFailure, 'deletion.previewFailure'))}</p><Action onClick={() => setAttempt(value => value + 1)}>{t('retry')}</Action></div>
          : !preview ? <p role="status">{t('loading')}</p>
            : <>
              <dl className="space-y-1">
                <div><dt className="font-medium">{t('roles')}</dt><dd>{preview.roles?.length ? preview.roles.join(', ') : t('noRoles')}</dd></div>
                <div><dt className="font-medium">{t('workspace')}</dt><dd>{preview.workspace?.name ?? t('unavailable')}</dd></div>
              </dl>
              <p>{t('deletion.stays')}</p>
              <p>{t('deletion.continues')}</p>
              <ServiceAccounts preview={preview} />
              <p>{t('deletion.sessions', { minutes: Math.ceil(preview.tokenValiditySeconds / 60) })}</p>
              {preview.lastAdministratorOfWorkspace && <p role="note" className="font-medium">{t('deletion.lastWorkspaceAdmin', { workspace: preview.lastAdministratorOfWorkspace.name })}</p>}
            </>}
        {refusal && <Notice message={t(`deletion.refusals.${refusal}`, { tenant: preview?.tenantName ?? t('organization') })} />}
        {failure && !refusal && <Notice message={t(failureKey(failure, 'deletion.failure'))} description={t('deletion.repeat')} />}
        {!refusal && <Field invalid={false} disabled={pending} className="min-w-0"><FieldLabel htmlFor={id}>{t('deletion.typedName', { user: user.username })}</FieldLabel><Input ref={input} id={id} type="text" autoComplete="off" spellCheck={false} value={typed} disabled={pending} onChange={event => setTyped(event.target.value)} className={`w-full min-w-0 ${focusRing}`} /></Field>}
        <AlertDialogFooter className="mt-4 flex-wrap gap-2">
          <AlertDialogCancel disabled={pending} className={focusRing}>{t('cancel')}</AlertDialogCancel>
          <Button type="submit" variant="destructive" size="md" disabled={blocked || !exact || pending} loading={pending} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}>{t(pending ? 'deletion.pending' : 'deletion.confirm')}</Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  </AlertDialog>
}

export interface Deleted { user: IamUser; preview: DeletionPreview; at: number }

// Until the user's last token expires it could still create a key, so the list is shown again.
export function DeletedNotice({ deleted, realmId, headingRef, onDismiss }: { deleted: Deleted; realmId: string; headingRef: RefObject<HTMLHeadingElement | null>; onDismiss: () => void }) {
  const { t, i18n: language } = useCopy()
  const [preview, setPreview] = useState(deleted.preview)
  const [status, setStatus] = useState('')
  const { user } = deleted
  const check = useCallback(async () => {
    setStatus(t('loading'))
    try {
      setPreview(await previewUserDeletion(realmId, user.userId))
      setStatus(t('deletion.checked'))
    } catch (cause) { setStatus(t(failureKey(failureOf(cause), 'deletion.previewFailure'))) }
  }, [realmId, user.userId, t])
  useEffect(() => { void check() }, [check])
  // Rounded up to the full minute: the time shown must never be before the last token has expired.
  const time = new Date(Math.ceil((deleted.at + preview.tokenValiditySeconds * 1000) / 60_000) * 60_000).toLocaleTimeString(language.language, { hour: '2-digit', minute: '2-digit' })
  return <section aria-labelledby="deleted-user-heading" className="min-w-0 space-y-3 rounded-lg border p-4">
    <h2 id="deleted-user-heading" ref={headingRef} tabIndex={-1} className={`text-lg font-semibold ${focusRing}`}>{t('deletion.done', { user: user.username })}</h2>
    <p>{t('deletion.lookAgain', { time })}</p>
    <ServiceAccounts preview={preview} />
    <p role="status">{status}</p>
    <div className="flex flex-wrap gap-2"><Action onClick={() => void check()}>{t('deletion.checkAgain')}</Action><Action onClick={onDismiss}>{t('close')}</Action></div>
  </section>
}
