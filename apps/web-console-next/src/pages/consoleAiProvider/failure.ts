export interface Failure { status?: number; code?: string }

export const failureOf = (cause: unknown): Failure => {
  const error = (cause && typeof cause === 'object' ? cause : {}) as Failure
  return { status: typeof error.status === 'number' ? error.status : undefined, code: typeof error.code === 'string' ? error.code : undefined }
}

// The server's refusals in plain words; its raw message is not shown.
const REFUSALS: Record<string, string> = {
  BYOK_WORKSPACE_SECRET_NOT_FOUND: 'errors.secretNotFound',
  BYOK_WORKSPACE_SECRET_UNRESOLVED: 'errors.secretUnchecked',
  BYOK_SECRET_REF_NOT_ALLOWED: 'errors.secretNotAllowed',
  BYOK_ENDPOINT_BLOCKED: 'errors.endpointBlocked',
  LLM_CONNECTION_EXISTS: 'errors.connectionExists',
  LLM_CONNECTION_LIMIT_REACHED: 'errors.connectionLimit',
  INVALID_LLM_PRICES: 'errors.invalidPrices',
  INVALID_LLM_CURRENCY: 'errors.invalidCurrency',
  LLM_CURRENCY_LOCKED: 'errors.currencyLocked',
}
export function errorKey({ status, code }: Failure) {
  if (code && REFUSALS[code]) return REFUSALS[code]
  if (status === undefined) return 'errors.network'
  if (status === 403) return 'errors.forbidden'
  if (status === 404) return 'errors.notFound'
  if (status === 501) return 'errors.unavailable'
  return 'errors.failed'
}
