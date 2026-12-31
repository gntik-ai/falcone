import { useTranslation } from 'react-i18next'
import { Link as RouterLink } from 'react-router-dom'
import { I18nProvider, Link, Page } from '@gntik-ai/ui'
import { PageHeader } from '@gntik-ai/blocks'
import { Guard } from '../shell/guards'
import i18n from '../i18n'
import es from '../locales/es/pages.console-runtime-page.json'
import en from '../locales/en/pages.console-runtime-page.json'

i18n.addResourceBundle('es', 'pages.console-runtime-page', es)
i18n.addResourceBundle('en', 'pages.console-runtime-page', en)

export default function ConsoleRuntimePage() {
  const { t, i18n: language } = useTranslation('pages.console-runtime-page')
  // The current public runtime endpoint describes the retired engine only. It exposes no
  // native worker health, so its readiness must never be presented as native worker status.
  return <Guard kind="observer" denialTitle={t('denialTitle')} denialDescription={t('denialDescription')}>
    <I18nProvider locale={language.language}>
      <Page width="default" className="console-runtime min-w-0 wrap-anywhere" header={<PageHeader as="div" title={t('title')} description={t('description')}
        breadcrumbs={null} status="" statuses={{}} meta={[]} actions={[]} tabs={null}
        labels={{ title: t('title'), description: t('description'), moreActions: t('sections'), sections: t('sections') }} />}>
        <p role="status">{t('nativeStatusAbsent')}</p>
        <Link render={<RouterLink to="/console/functions" />} underline="always" className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring">{t('inspectFunctions')}</Link>
        <Link render={<RouterLink to="/console/mcp/servers" />} underline="always" className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring">{t('inspectHostedMcp')}</Link>
      </Page>
    </I18nProvider>
  </Guard>
}
