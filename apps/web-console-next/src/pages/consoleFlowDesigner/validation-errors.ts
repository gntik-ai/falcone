import type { ValidationError } from './flows'
import { formatMessage } from './messages'

const required: Record<string, string[]> = {
  'FLW-E001': ['nodeId'], 'FLW-E002': ['nodeId'], 'FLW-E003': ['nodeId', 'target'],
  'FLW-E004': ['flowId', 'flowVersion'], 'FLW-E005': ['expression', 'engine'],
  'FLW-E006': ['taskType'], 'FLW-E007': ['schedule'], 'FLW-E008': ['duration', 'nodeId'], 'FLW-E009': ['nodeId'],
  NATIVE_MONGO_UNAVAILABLE: ['nodeId'],
  UNSUPPORTED_OPERATION: ['nodeId'],
  INVALID_APPROVERS: ['stepName'],
  APPROVAL_SETTINGS_INVALID: ['stepName', 'field', 'reason'],
  WEBHOOK_PATH_DUPLICATE: [],
}

// Preserve the post-blueprint formatter: structured parameters, safe fallbacks, no server copy.
export function describeFlowValidationError(error: Pick<ValidationError, 'code' | 'nodeId' | 'params'>, locale = 'es'): string {
  if (error.code === 'NATIVE_LIMIT_UNSUPPORTED') {
    const fields: Record<string, string> = { maxItems: 'maxItemsHint', maxConcurrency: 'maxConcurrencyHint', failurePolicy: 'failurePolicyHint', timeout: 'runTimeoutHint' }
    const field = error.params?.field
    return formatMessage(typeof field === 'string' && Object.hasOwn(fields, field) ? fields[field] : 'validationUnknown', {}, locale)
  }
  // One code, one message per reason the native engine would refuse the flow.
  if (error.code === 'NATIVE_DEFINITION_REJECTED') {
    const reason = error.params?.reason
    if (typeof reason !== 'string') return formatMessage('validationUnknown', {}, locale)
    const message = formatMessage(`nativeRefusal.${reason}`, error.params as Record<string, string>, locale)
    return message === `nativeRefusal.${reason}` ? formatMessage('validationUnknown', {}, locale) : message
  }
  if (!Object.hasOwn(required, error.code)) return formatMessage('validationUnknown', {}, locale)
  const params = error.params
  const complete = params && required[error.code].every((name) => typeof params[name] === 'string')
  if (complete && error.code === 'APPROVAL_SETTINGS_INVALID') {
    const values = params as Record<string, string>
    return formatMessage('validationApproval', { ...values, reason: formatMessage(`approvalReason.${values.reason}`, {}, locale) }, locale)
  }
  if (complete && error.code === 'FLW-E005' && params.reason === 'unclosedTemplate') {
    return formatMessage('validationUnclosedTemplate', params as Record<string, string>, locale)
  }
  if (complete && error.code === 'FLW-E005' && typeof params.stepName === 'string') {
    return formatMessage('validationStepName', params as Record<string, string>, locale)
  }
  if (complete && error.code === 'FLW-E005' && typeof params.propertyName === 'string') {
    return formatMessage('validationPropertyName', params as Record<string, string>, locale)
  }
  return formatMessage(`${complete ? 'validationParams' : 'validation'}.${error.code}`, complete ? params as Record<string, string> : {}, locale)
}
