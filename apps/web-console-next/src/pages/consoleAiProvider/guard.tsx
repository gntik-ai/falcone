import type { ReactNode } from 'react'
import { Guard } from '../../shell/guards'
import { useCopy } from './copy'

export function AiProviderGuard({ children }: { children: ReactNode }) {
  const { t } = useCopy()
  return <Guard kind="ai-provider" denialTitle={t('guardDenied')} denialDescription={t('guardDeniedDescription')}>{children}</Guard>
}
