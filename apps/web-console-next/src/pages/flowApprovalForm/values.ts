// The values of an approval form: what the person typed, and the one fixed form the engine receives.
// Numbers become JSON numbers and dates YYYY-MM-DD, whatever the language of the console.

export type ApprovalFieldType = 'text' | 'number' | 'boolean' | 'date' | 'choice'

export interface ApprovalField {
  name: string
  label: string
  type: ApprovalFieldType
  required?: boolean
  options?: string[]
  maxLength?: number
}

// Keyed by field position. A choice holds the position of the picked option, a boolean 'true' or 'false'.
export type TypedValues = Record<number, string>
export type ValueReason = 'required' | 'unknown_field' | 'invalid_type' | 'invalid_date' | 'invalid_choice' | 'too_long' | 'invalid_text' | 'too_large' | 'expected_object' | 'no_form'
export type FieldErrors = Record<number, ValueReason>

// Grouping and decimal marks per console language. A number in the other style is refused, not guessed.
const NUMBER_STYLES = {
  en: { pattern: /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/, group: /,/g, decimal: '.' },
  es: { pattern: /^[+-]?(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/, group: /\./g, decimal: ',' },
}

export function parseNumber(text: string, language: string): number | null {
  const style = language.startsWith('es') ? NUMBER_STYLES.es : NUMBER_STYLES.en
  const typed = text.trim()
  if (!style.pattern.test(typed)) return null
  const value = Number(typed.replace(style.group, '').replace(style.decimal, '.'))
  return Number.isFinite(value) ? value : null
}

function isDate(value: string) {
  const time = Date.parse(value)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

/** The values to send and what is wrong with each field. An empty optional field is left out. */
export function readValues(form: ApprovalField[], typed: TypedValues, language: string): { values: Record<string, string | number | boolean>; errors: FieldErrors } {
  const entries: Array<[string, string | number | boolean]> = []
  const errors: FieldErrors = {}
  form.forEach((field, index) => {
    const raw = typed[index] ?? ''
    if (raw === '' || (field.type === 'number' && raw.trim() === '')) {
      if (field.required) errors[index] = 'required'
      return
    }
    if (field.type === 'number') {
      const value = parseNumber(raw, language)
      if (value === null) errors[index] = 'invalid_type'
      else entries.push([field.name, value])
    } else if (field.type === 'boolean') entries.push([field.name, raw === 'true'])
    else if (field.type === 'choice') {
      const option = field.options?.[Number(raw)]
      if (option === undefined) errors[index] = 'invalid_choice'
      else entries.push([field.name, option])
    } else if (field.type === 'date') {
      if (!isDate(raw)) errors[index] = 'invalid_date'
      else entries.push([field.name, raw])
    } else if (field.maxLength !== undefined && [...raw].length > field.maxLength) errors[index] = 'too_long'
    else entries.push([field.name, raw])
  })
  // fromEntries defines own properties, so a field may be called anything, "__proto__" included.
  return { values: Object.fromEntries(entries), errors }
}

/** A recorded answer in the console's language. */
export function formatValue(type: ApprovalFieldType | undefined, value: unknown, language: string, yes: string, no: string): string {
  if (typeof value === 'boolean') return value ? yes : no
  if (typeof value === 'number') return new Intl.NumberFormat(language, { maximumFractionDigits: 20 }).format(value)
  if (type === 'date' && typeof value === 'string' && isDate(value)) return new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
  return typeof value === 'string' ? value : JSON.stringify(value)
}
