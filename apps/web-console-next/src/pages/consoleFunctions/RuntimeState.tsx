import type { FunctionAction } from './api'
import { functionState } from './api'
import { focusRing, useCopy } from './copy'

export function RuntimeState({ action, retry }: { action: FunctionAction; retry: () => void }) {
  const { t } = useCopy()
  const mode = action.provisioning?.runtimeMode
  const reason = action.provisioning?.failureReason
  const knownReason = ['oci_not_authorized', 'base_disabled', 'base_mismatch'].includes(reason ?? '')
  const unavailable = functionState(action) === 'unavailable'
  if (!mode && !knownReason && !unavailable) return null
  return <div className="min-w-0 space-y-2">
    {mode && <p>{t(`runtimeMode.${mode}`)}</p>}
    {knownReason && <p><span>{reason}</span>{t('runtimeFailureSeparator')}<span>{t(`runtimeFailure.${reason}`)}</span></p>}
    {unavailable && <button type="button" className={`rounded-md border border-border px-3 py-2 text-sm font-medium ${focusRing}`} onClick={retry}>{t('retry')}</button>}
  </div>
}
