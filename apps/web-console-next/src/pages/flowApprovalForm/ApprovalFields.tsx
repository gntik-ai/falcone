// The inputs of an approval form, shared by the approve dialog and the preview in the designer.
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import en from '../../locales/en/pages.flow-approval-form.json'
import es from '../../locales/es/pages.flow-approval-form.json'
import type { ApprovalField, FieldErrors, TypedValues } from './values'

i18n.addResourceBundle('es', 'pages.flow-approval-form', es)
i18n.addResourceBundle('en', 'pages.flow-approval-form', en)

const control = 'w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-focus-ring aria-invalid:border-destructive'

export function ApprovalFields({ idBase, form, typed, errors = {}, disabled = false, onChange }: {
  idBase: string; form: ApprovalField[]; typed: TypedValues; errors?: FieldErrors; disabled?: boolean
  onChange: (index: number, value: string) => void
}) {
  const { t } = useTranslation('pages.flow-approval-form')
  return <div className="min-w-0 space-y-3">
    {form.map((field, index) => {
      const id = `${idBase}-${index}`
      const reason = errors[index]
      const hint = field.type === 'number' ? t('numberHint') : field.type === 'text' && field.maxLength ? t('maxLengthHint', { count: field.maxLength }) : ''
      const described = [hint ? `${id}-hint` : '', reason ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined
      const props = { id, disabled, className: control, 'aria-invalid': reason ? true : undefined, 'aria-describedby': described, 'aria-required': field.required || undefined, 'data-testid': `approval-field-${index}` }
      const value = typed[index] ?? ''
      const change = (event: { target: { value: string } }) => onChange(index, event.target.value)
      return <div key={index} className="min-w-0 space-y-1">
        <label htmlFor={id} className="block text-sm font-medium wrap-anywhere">{field.label}{field.required && <span className="text-muted-foreground"> {t('required')}</span>}</label>
        {field.type === 'boolean' || field.type === 'choice'
          ? <select {...props} value={value} onChange={change}>
            <option value="">{t('choose')}</option>
            {field.type === 'boolean'
              ? <><option value="true">{t('yes')}</option><option value="false">{t('no')}</option></>
              : (Array.isArray(field.options) ? field.options : []).map((option, position) => <option key={position} value={String(position)}>{String(option)}</option>)}
          </select>
          : <input {...props} type={field.type === 'date' ? 'date' : 'text'} inputMode={field.type === 'number' ? 'decimal' : undefined} value={value} onChange={change} />}
        {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
        {reason && <p id={`${id}-error`} className="text-sm text-destructive-text" role="alert">{t(`error.${reason}`)}</p>}
      </div>
    })}
  </div>
}
