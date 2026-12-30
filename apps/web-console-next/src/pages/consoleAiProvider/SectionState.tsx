import { Alert, Button, Text } from '@gntik-ai/ui'
import { useCopy } from './copy'
import { errorKey, type Failure } from './failure'
import { focusRing } from './ProviderForm'

// Loading and failure of one section, so that it does not blank the rest of the page.
export function SectionState({ loading, failure, onRetry }: { loading: boolean; failure: Failure | null; onRetry: () => void }) {
  const { t } = useCopy()
  if (loading) return <Text as="p" variant="body" tone="muted" role="status">{t('sectionLoading')}</Text>
  if (!failure) return null
  return <div className="min-w-0 space-y-2">
    <Alert tone="destructive" role="alert" title={t('sectionFailed')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(errorKey(failure))} />
    <Button type="button" variant="secondary" size="sm" loading={false} disabled={false} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing} onClick={onRetry}>{t('errorPanel.retry')}</Button>
  </div>
}
