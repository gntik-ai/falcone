// Money crosses the API as millionths of the currency unit. It is handled as integers, so amounts
// below one cent are neither rounded away nor shown as zero.
const MICROS = 1_000_000n
const MAX_MICROS = 9223372036854775807n

const separator = (locale: string) => new Intl.NumberFormat(locale).formatToParts(1.5).find((part) => part.type === 'decimal')?.value ?? '.'
const fractionOf = (micros: bigint, minimum: number) => (micros % MICROS).toString().padStart(6, '0').replace(/0+$/, '').padEnd(minimum, '0')

export function formatAmount(micros: string | number, currency: string, locale: string) {
  const value = BigInt(micros)
  return `${new Intl.NumberFormat(locale).format(value / MICROS)}${separator(locale)}${fractionOf(value, 2)} ${currency}`
}

// The same amount as typed text: no grouping, so it reads back as the same value.
export function amountText(micros: string, locale: string) {
  const value = BigInt(micros)
  const fraction = fractionOf(value, 0)
  return `${value / MICROS}${fraction ? separator(locale) + fraction : ''}`
}

// At most six decimals and no thousands separators. In a locale with a decimal comma, a point before
// exactly three digits reads as a thousands separator, so it is refused rather than guessed.
export function parseAmount(text: string, locale: string): string | null {
  const match = /^(\d+)(?:([.,])(\d{1,6}))?$/.exec(text.trim())
  if (!match) return null
  const [, whole, mark, fraction = ''] = match
  const decimal = separator(locale)
  if (mark && mark !== decimal && (decimal === '.' || fraction.length === 3)) return null
  const micros = BigInt(whole) * MICROS + BigInt(fraction.padEnd(6, '0'))
  return micros <= MAX_MICROS ? String(micros) : null
}

// The limit counts from the first instant of the UTC month to the first instant of the next one.
export function monthBounds(now = new Date()) {
  return {
    from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  }
}
