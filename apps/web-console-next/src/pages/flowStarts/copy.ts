import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import en from '../../locales/en/pages.console-flow-designer-page.json'
import es from '../../locales/es/pages.console-flow-designer-page.json'
i18n.addResourceBundle('en', 'pages.console-flow-designer-page', en)
i18n.addResourceBundle('es', 'pages.console-flow-designer-page', es)
export const useStartCopy = () => useTranslation('pages.console-flow-designer-page', { keyPrefix: 'starts' })

export function formatStartTime(value: string, language: string, timezone = 'UTC'): string {
  try { return `${new Intl.DateTimeFormat(language, { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))} (${timezone})` }
  catch { return value }
}
