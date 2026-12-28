import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import es from '../../locales/es/pages.console-ai-provider-page.json'
import en from '../../locales/en/pages.console-ai-provider-page.json'

i18n.addResourceBundle('es', 'pages.console-ai-provider-page', es)
i18n.addResourceBundle('en', 'pages.console-ai-provider-page', en)
export const useCopy = () => useTranslation('pages.console-ai-provider-page')
