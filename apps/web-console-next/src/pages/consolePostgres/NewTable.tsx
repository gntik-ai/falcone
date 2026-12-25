import { useRef, useState, type FormEvent } from 'react'
import { Checkbox, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, FieldError, FieldLabel, Input, SimpleSelect, Text, useToast } from '@gntik-ai/ui'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { JsonValue } from '@in-falcone/console-api/http'
import { Action } from './States'
import { useCopy, focusRing } from './copy'

const TYPES = ['text', 'integer', 'numeric', 'boolean', 'timestamptz', 'uuid', 'jsonb']
// The server rewrites other spellings (case, edge underscores), so only names it keeps verbatim are sent.
const NAME = /^[a-z]([a-z0-9_]{0,61}[a-z0-9])?$/
const SYSTEM_PREFIX = /^(pg|sql)_/
// The default key, the tenant isolation column and PostgreSQL's own system columns.
const RESERVED = ['id', 'tenant_id', 'tableoid', 'xmin', 'xmax', 'cmin', 'cmax', 'ctid']
type Column = { key: number; name: string; type: string; nullable: boolean }

function nameError(name: string, required: string) {
  if (!name) return required
  return NAME.test(name) && !SYSTEM_PREFIX.test(name) ? null : 'invalidName'
}
function columnError(column: Column, columns: Column[]) {
  if (RESERVED.includes(column.name)) return 'reservedColumn'
  return nameError(column.name, 'columnNameRequired') ?? (columns.some((other) => other.key !== column.key && other.name === column.name) ? 'duplicateColumn' : null)
}

function NameField({ id, label, value, error, busy, change }: { id: string; label: string; value: string; error: string | null; busy: boolean; change: (value: string) => void }) {
  return <Field invalid={Boolean(error)} disabled={busy} className="min-w-0"><FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input id={id} type="text" size="md" value={value} onChange={(event) => change(event.target.value)} readOnly={busy} autoComplete="off" spellCheck={false} aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined} leadingIcon={undefined} trailingIcon={undefined} leadingAddon={undefined} trailingAddon={undefined} className={`w-full min-w-0 ${focusRing}`} />
    {error && <FieldError id={`${id}-error`} match={true} role="alert">{error}</FieldError>}
  </Field>
}

export function NewTable({ path, schema, close, created, opener }: { path: string; schema: string; close: () => void; created: () => void; opener: HTMLElement | null }) {
  const { t } = useCopy(), toast = useToast()
  const [open, setOpen] = useState(true), [name, setName] = useState(''), [columns, setColumns] = useState<Column[]>([])
  const [submitted, setSubmitted] = useState(false), [busy, setBusy] = useState(false)
  const [nameFailure, setNameFailure] = useState<string | null>(null), [failure, setFailure] = useState<string | null>(null)
  const sending = useRef(false), nextKey = useRef(0)
  const nameCode = submitted ? nameError(name, 'tableNameRequired') : null
  const change = (key: number, patch: Partial<Column>) => { setFailure(null); setColumns((current) => current.map((column) => column.key === key ? { ...column, ...patch } : column)) }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending.current) return
    setSubmitted(true); setNameFailure(null); setFailure(null)
    const invalid = nameError(name, 'tableNameRequired') ? 'pg-table-name' : columns.filter((column) => columnError(column, columns)).map((column) => `pg-column-${column.key}`)[0]
    if (invalid) { document.getElementById(invalid)?.focus(); return }
    sending.current = true; setBusy(true)
    try {
      await requestConsoleSessionJson(path, { method: 'POST', body: { tableName: name, columns: [
        { columnName: 'id', dataType: 'uuid', nullable: false, defaultExpression: 'gen_random_uuid()', constraints: { primaryKey: true } },
        ...columns.map((column) => ({ columnName: column.name, dataType: column.type, nullable: column.nullable })),
      ] } as JsonValue })
      toast.add({ title: t('tableCreated', { name }), description: undefined, tone: 'success', priority: 'low' })
      created(); setOpen(false)
    } catch (cause) {
      const error = cause as { status?: number; code?: string; message?: string }
      if (error.status === 409) setNameFailure(t('duplicateTable'))
      else if (error.status === 400 && /tableName|^DDL request rejected: Table \S+ must/.test(error.message ?? '')) setNameFailure(t('invalidName'))
      else setFailure(error.status === 401 ? t('submit401') : error.status === 403 ? t('submit403') : error.status === 400 && error.message ? error.message : t('serverError'))
    } finally { sending.current = false; setBusy(false) }
  }

  return <Dialog open={open} modal={true} disablePointerDismissal={true} onOpenChange={(next, event) => { if (busy) event.cancel(); else setOpen(next) }} onOpenChangeComplete={(next) => { if (!next) close() }}>
    <DialogContent size="md" presentation="responsive" showClose={true} closeLabel={t('close')} container={undefined} keepMounted={false} initialFocus={true} finalFocus={() => opener?.isConnected ? opener : document.getElementById('pg-heading')} className="min-w-0 max-w-full wrap-anywhere" data-testid="pg-new-table">
      <DialogHeader><DialogTitle>{t('newTable')}</DialogTitle><DialogDescription>{t('newTableDescription', { schema })}</DialogDescription></DialogHeader>
      <form noValidate onSubmit={(event) => void submit(event)} className="contents">
        <DialogBody className="min-w-0 space-y-4">
          <NameField id="pg-table-name" label={t('newTableName')} value={name} busy={busy} error={nameFailure ?? (nameCode && t(nameCode))} change={(value) => { setName(value); setNameFailure(null); setFailure(null) }} />
          <Text as="p" variant="supporting" tone="muted">{t('nameRules')}</Text>
          <Text as="p" variant="body" tone="default">{t('idKey')}</Text>
          {columns.map((column, index) => {
            const code = submitted ? columnError(column, columns) : null, number = index + 1
            return <fieldset key={column.key} className="min-w-0 space-y-2">
              <legend><Text as="span" variant="label" tone="default">{t('columnNumber', { number })}</Text></legend>
              <NameField id={`pg-column-${column.key}`} label={t('newColumnName', { number })} value={column.name} busy={busy} error={code && t(code)} change={(value) => change(column.key, { name: value })} />
              <Field invalid={false} disabled={busy} className="min-w-0"><FieldLabel htmlFor={`pg-column-type-${column.key}`}>{t('newColumnType', { number })}</FieldLabel><SimpleSelect id={`pg-column-type-${column.key}`} value={column.type} defaultValue="text" placeholder={t('type')} clearable={false} size="md" items={TYPES.map((value) => ({ value, label: value }))} onValueChange={(value) => change(column.key, { type: value ?? 'text' })} className={`w-full min-w-0 ${focusRing}`} /></Field>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <Checkbox label={t('mayBeEmpty')} description={undefined} checked={column.nullable} defaultChecked={true} disabled={busy} indeterminate={false} onCheckedChange={(nullable) => change(column.key, { nullable })} className={focusRing} />
                <Action disabled={busy} aria-label={t('removeColumnNumber', { number })} onClick={() => setColumns(columns.filter((other) => other.key !== column.key))}>{t('removeColumn')}</Action>
              </div>
            </fieldset>
          })}
          <Action disabled={busy} onClick={() => setColumns([...columns, { key: nextKey.current++, name: '', type: 'text', nullable: true }])}>{t('addColumn')}</Action>
          {failure && <Text as="p" variant="body" tone="default" role="alert">{failure}</Text>}
        </DialogBody>
        <DialogFooter className="flex-wrap gap-2">
          <Action disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Action>
          <Action type="submit" variant="primary" busy={busy}>{t(busy ? 'creatingTable' : 'createTable')}</Action>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
