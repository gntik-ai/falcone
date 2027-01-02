import { useCopy } from '../copy'
// Expression input with inline FLW-E005 syntax validation (change: add-console-flow-designer).
//
// Uses the SAME expression engine (CEL via cel-js) as the shared validator, so the inline
// feedback agrees with the Problems panel and the server's validate endpoint.
import { createContext, useContext, useId } from 'react'

import { isExpressionParseable, isTemplateParseable, unusableStepName } from '../semanticValidation'
import { Input } from '@gntik-ai/ui'
import { Field, FieldLabel as Label } from '@gntik-ai/ui'

interface ExpressionFieldProps {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  description?: string
  template?: boolean
}

// The flow's step ids, to explain a failure caused by a step name.
export const ExpressionNamesContext = createContext<string[]>([])

export const StepIdsContext = createContext<string[]>([])

export function ExpressionField({ label, value, onChange, placeholder, description, template = false }: ExpressionFieldProps) {
  const { t, i18n } = useCopy()
  const id = useId()
  const invalid = value.length > 0 && !(template ? isTemplateParseable(value) : isExpressionParseable(value))
  const stepIds = useContext(StepIdsContext)
  const names = useContext(ExpressionNamesContext)
  const stepName = invalid ? unusableStepName(value, stepIds) : undefined
  return (
    <Field invalid={false} className="space-y-1">
      <Label htmlFor={id}>
        {label} <span className="font-mono text-xs text-muted-foreground">{t('expression')}</span>
      </Label>
      <Input
        id={id}
        list={names.length ? `${id}-expressions` : undefined}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className={invalid ? 'border-destructive font-mono' : 'font-mono'}
        aria-invalid={invalid}
      />
      {names.length > 0 && <datalist id={`${id}-expressions`}>{names.map(name => <option key={name} value={template ? '${' + name + '}' : name} />)}</datalist>}
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      {invalid ? (
        <p data-testid="expression-field-error" className="text-xs text-destructive">
          {stepName ? t('expressionStepNameError', { stepName }) : t('expressionError')}
        </p>
      ) : null}
    </Field>
  )
}
