import { useId, useRef, useState } from 'react'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Field, FieldLabel, Input, Text } from '@gntik-ai/ui'
import type { ApiError } from '@in-falcone/console-api/http'

const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
export interface DeleteDialogCopy { title: string; impact: string; typedName: string; cancel: string; confirm: string; pending: string }
export type DeleteFailure = Partial<Pick<ApiError, 'status' | 'code' | 'message' | 'detail'>>

// The Storage typed-name confirmation, shared by the pages that delete one named resource.
// `onClose` reports whether the resource turned out to be gone already, so the list can be reloaded.
export function DeleteDialog({ name, copy, onDelete, errorMessage, onDeleted, onClose, finalFocus }: {
  name: string; copy: DeleteDialogCopy; onDelete: () => Promise<unknown>; errorMessage: (failure: DeleteFailure) => string
  onDeleted: () => void; onClose: (stale: boolean) => void; finalFocus: () => HTMLElement | boolean | null
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const inFlight = useRef(false)
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<DeleteFailure | null>(null)
  const exact = typed === name
  const close = () => onClose(failure?.status === 404)
  async function send() {
    if (!exact || inFlight.current) return
    inFlight.current = true; setPending(true); setFailure(null)
    try {
      await onDelete()
      onDeleted()
    } catch (cause) {
      setFailure((cause && typeof cause === 'object' ? cause : {}) as DeleteFailure)
    } finally { inFlight.current = false; setPending(false) }
  }
  return <AlertDialog open={true} onOpenChange={(next, event) => { if (!next) { if (inFlight.current) event.cancel(); else close() } }}>
    <AlertDialogContent size="md" aria-modal="true" container={undefined} initialFocus={() => input.current ?? true} finalFocus={finalFocus} className="min-w-0 wrap-anywhere" data-testid="delete-resource-dialog">
      <AlertDialogHeader tone="destructive" icon={undefined}><AlertDialogTitle>{copy.title}</AlertDialogTitle><AlertDialogDescription>{copy.impact}</AlertDialogDescription></AlertDialogHeader>
      <form className="mt-4 min-w-0 space-y-4" onSubmit={(event) => { event.preventDefault(); void send() }}>
        {failure && <div role="alert"><Text as="p" variant="body" tone="destructive">{errorMessage(failure)}</Text></div>}
        <Field invalid={false} disabled={pending} className="min-w-0"><FieldLabel htmlFor={id}>{copy.typedName}</FieldLabel><Input ref={input} id={id} type="text" autoComplete="off" value={typed} placeholder={name} disabled={pending} onChange={(event) => setTyped(event.target.value)} className="w-full min-w-0" /></Field>
        <AlertDialogFooter className="mt-4 flex-wrap gap-2"><AlertDialogCancel disabled={pending} className={focus}>{copy.cancel}</AlertDialogCancel>
          <Button type="submit" variant="destructive" size="md" disabled={!exact || pending} loading={pending} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focus}>{pending ? copy.pending : copy.confirm}</Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  </AlertDialog>
}
