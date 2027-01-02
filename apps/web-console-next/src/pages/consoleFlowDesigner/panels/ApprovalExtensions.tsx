// The form and the email reminders of an approval step. Every change goes straight into the
// definition, so the canvas, the YAML view and the saved flow say the same.
import { useId, useState } from 'react'
import { Input, Textarea } from '@gntik-ai/ui'

import { useCopy } from '../copy'
import { DesignerButton as Button } from '../controls'
import { ApprovalFields } from '../../flowApprovalForm/ApprovalFields'
import type { ApprovalField, ApprovalFieldType, TypedValues } from '../../flowApprovalForm/values'
import type { ApprovalNode, ApprovalReminders } from '../flows'

const TYPES: ApprovalFieldType[] = ['text', 'number', 'boolean', 'date', 'choice']
const select = 'w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-focus-ring'

// Addresses typed on one line: kept as typed while they still read as the same list, and replaced when the
// definition changes. Only for recipients, because it trims entries and drops empty ones.
function RecipientsInput({ id, list, onChange, describedBy }: { id: string; list: string[]; describedBy?: string; onChange: (next: string[]) => void }) {
  const canonical = JSON.stringify(list)
  const [draft, setDraft] = useState({ canonical, text: list.join(', ') })
  if (draft.canonical !== canonical) setDraft({ canonical, text: list.join(', ') })
  return <Input id={id} value={draft.text} aria-describedby={describedBy} onChange={(event) => {
    const next = event.target.value.split(',').map((entry) => entry.trim()).filter(Boolean)
    setDraft({ canonical: JSON.stringify(next), text: event.target.value })
    onChange(next)
  }} />
}

// A choice option is a value that later expressions compare, so it is stored exactly as typed: one box
// per option, where an empty one, surrounding spaces and line breaks are all part of the value.
function OptionsEditor({ options, onChange }: { options: string[]; onChange: (next: string[]) => void }) {
  const { t } = useCopy()
  const id = useId()
  return <fieldset className="min-w-0 space-y-2">
    <legend className="text-sm">{t('form.options')}</legend>
    {options.map((option, index) => <div key={index} className="min-w-0 space-y-1">
      <label htmlFor={`${id}-${index}`} className="block text-sm">{t('form.option', { index: index + 1 })}</label>
      <Textarea id={`${id}-${index}`} rows={1} value={String(option)} className="w-full min-w-0"
        onChange={(event) => onChange(options.map((entry, position) => (position === index ? event.target.value : entry)))} />
      <Button size="sm" variant="ghost" onClick={() => onChange(options.filter((_, position) => position !== index))}>{t('form.removeOption', { index: index + 1 })}</Button>
    </div>)}
    <Button size="sm" variant="secondary" disabled={options.length >= 50} onClick={() => onChange([...options, ''])}>{t('form.addOption')}</Button>
  </fieldset>
}

// Sets a key, or leaves it out of the definition when there is nothing to say.
function withSetting<T extends object>(value: T, key: keyof T, setting: unknown): T {
  const next = { ...value } as Record<string, unknown>
  if (setting === undefined || setting === '' || setting === false) delete next[key as string]
  else next[key as string] = setting
  return next as T
}

const count = (value: string) => (value === '' || !Number.isFinite(Number(value)) ? undefined : Number(value))

function FieldEditor({ field, index, onChange, onRemove }: { field: ApprovalField; index: number; onChange: (next: ApprovalField) => void; onRemove: () => void }) {
  const { t } = useCopy()
  const id = useId()
  const set = (key: keyof ApprovalField, setting: unknown) => onChange(withSetting(field, key, setting))
  return <fieldset className="min-w-0 space-y-2 rounded-lg border border-border p-2" data-testid={`approval-form-editor-${index}`}>
    <legend className="px-1 text-xs font-semibold">{t('form.field', { index: index + 1 })}</legend>
    <label htmlFor={`${id}-name`} className="block text-sm">{t('form.name')}</label>
    <Input id={`${id}-name`} value={field.name ?? ''} onChange={(event) => onChange({ ...field, name: event.target.value })} className="font-mono" />
    <label htmlFor={`${id}-label`} className="block text-sm">{t('form.label')}</label>
    <Input id={`${id}-label`} value={field.label ?? ''} onChange={(event) => onChange({ ...field, label: event.target.value })} />
    <label htmlFor={`${id}-type`} className="block text-sm">{t('form.type')}</label>
    <select id={`${id}-type`} className={select} value={field.type} onChange={(event) => {
      const type = event.target.value as ApprovalFieldType
      const next: ApprovalField = { ...field, type }
      if (type === 'choice') next.options ??= []
      else delete next.options
      if (type !== 'text') delete next.maxLength
      onChange(next)
    }}>
      {TYPES.map((type) => <option key={type} value={type}>{t(`form.types.${type}`)}</option>)}
    </select>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={field.required === true} onChange={(event) => set('required', event.target.checked)} />{t('form.required')}</label>
    {field.type === 'choice' && <OptionsEditor options={Array.isArray(field.options) ? field.options : []} onChange={(options) => onChange({ ...field, options })} />}
    {field.type === 'text' && <>
      <label htmlFor={`${id}-max`} className="block text-sm">{t('form.maxLength')}</label>
      <Input id={`${id}-max`} type="number" min={1} value={field.maxLength ?? ''} onChange={(event) => set('maxLength', count(event.target.value))} />
    </>}
    <Button size="sm" variant="ghost" onClick={onRemove}>{t('form.remove', { index: index + 1 })}</Button>
  </fieldset>
}

function FormEditor({ node, onChange }: { node: ApprovalNode; onChange: (next: ApprovalNode) => void }) {
  const { t } = useCopy()
  const id = useId()
  const [preview, setPreview] = useState<TypedValues>({})
  // A definition typed in the YAML view may hold anything until it is corrected.
  const fields = Array.isArray(node.form) ? node.form.filter((field) => field !== null && typeof field === 'object') : []
  const setFields = (next: ApprovalField[]) => {
    setPreview({})
    onChange(next.length ? { ...node, form: next } : withSetting(node, 'form', undefined))
  }
  const add = () => {
    const names = new Set(fields.map((field) => field.name))
    let number = fields.length + 1
    while (names.has(`field${number}`)) number += 1
    setFields([...fields, { name: `field${number}`, label: t('form.field', { index: number }), type: 'text' }])
  }
  return <section className="min-w-0 space-y-2" aria-labelledby={`${id}-title`} data-testid="approval-form-settings">
    <h3 id={`${id}-title`} className="text-sm font-semibold">{t('form.title')}</h3>
    <p className="text-xs text-muted-foreground">{t('form.help')}</p>
    {fields.map((field, index) => <FieldEditor key={index} field={field} index={index}
      onChange={(next) => setFields(fields.map((entry, position) => (position === index ? next : entry)))}
      onRemove={() => setFields(fields.filter((_, position) => position !== index))} />)}
    <Button size="sm" variant="secondary" disabled={fields.length >= 20} onClick={add}>{t('form.add')}</Button>
    {fields.length > 0 && <div role="group" aria-label={t('form.preview')} className="min-w-0 space-y-2 rounded-lg border border-dashed border-border p-2" data-testid="approval-form-preview">
      <p className="text-xs font-semibold">{t('form.preview')}</p>
      <ApprovalFields idBase={`${id}-preview`} form={fields} typed={preview} onChange={(index, value) => setPreview((current) => ({ ...current, [index]: value }))} />
    </div>}
  </section>
}

function ReminderEditor({ node, onChange }: { node: ApprovalNode; onChange: (next: ApprovalNode) => void }) {
  const { t } = useCopy()
  const id = useId()
  const reminders = node.reminders && typeof node.reminders === 'object' ? node.reminders : undefined
  const set = (key: keyof ApprovalReminders, setting: unknown) => onChange({ ...node, reminders: withSetting(reminders!, key, setting) })
  const textSetting = (key: 'subject' | 'after' | 'every', mono = false) => <>
    <label htmlFor={`${id}-${key}`} className="block text-sm">{t(`reminderSettings.${key}`)}</label>
    <Input id={`${id}-${key}`} value={reminders?.[key] ?? ''} onChange={(event) => set(key, event.target.value)} className={mono ? 'font-mono' : undefined} />
  </>
  return <section className="min-w-0 space-y-2" aria-labelledby={`${id}-title`} data-testid="approval-reminder-settings">
    <h3 id={`${id}-title`} className="text-sm font-semibold">{t('reminderSettings.title')}</h3>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={reminders !== undefined}
      onChange={(event) => onChange(event.target.checked ? { ...node, reminders: { to: [], onStart: true } } : withSetting(node, 'reminders', undefined))} />{t('reminderSettings.enable')}</label>
    {reminders && <>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">{t('reminderSettings.help')}</p>
      <label htmlFor={`${id}-to`} className="block text-sm">{t('reminderSettings.to')}</label>
      <RecipientsInput id={`${id}-to`} describedBy={`${id}-help`} list={Array.isArray(reminders.to) ? reminders.to : []} onChange={(to) => onChange({ ...node, reminders: { ...reminders, to } })} />
      {textSetting('subject')}
      <label htmlFor={`${id}-text`} className="block text-sm">{t('reminderSettings.text')}</label>
      <Textarea id={`${id}-text`} value={reminders.text ?? ''} onChange={(event) => set('text', event.target.value)} className="w-full min-w-0" />
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={reminders.onStart === true} onChange={(event) => set('onStart', event.target.checked)} />{t('reminderSettings.onStart')}</label>
      {textSetting('after', true)}
      {textSetting('every', true)}
      <label htmlFor={`${id}-max`} className="block text-sm">{t('reminderSettings.max')}</label>
      <Input id={`${id}-max`} type="number" min={1} max={10} value={reminders.max ?? ''} onChange={(event) => set('max', count(event.target.value))} />
    </>}
  </section>
}

export function ApprovalExtensions({ node, onChange }: { node: ApprovalNode; onChange: (next: ApprovalNode) => void }) {
  return <>
    <FormEditor key={`form-${node.id}`} node={node} onChange={onChange} />
    <ReminderEditor key={`reminders-${node.id}`} node={node} onChange={onChange} />
  </>
}
