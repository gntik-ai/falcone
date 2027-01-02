// The approval steps of a run: the one that waits, and for each decided one the decision, who took
// it and when. The comment is never received by this view's data.
import { useTranslation } from 'react-i18next'
import { Text } from '@gntik-ai/ui'
import { readConsoleShellSession } from '@in-falcone/console-api/session'
import type { ExecutionNodeDetail } from './api'
import { useUserNames } from './useUserNames'
import { formatValue } from '../flowApprovalForm/values'

export function Decisions({ waitingNodeId, nodes }: { waitingNodeId: string | null; nodes: ExecutionNodeDetail[] }) {
  const { t, i18n } = useTranslation('pages.console-flow-run-page')
  const decided = nodes.filter((node) => node.decision)
  const self = readConsoleShellSession()?.principal?.userId
  const names = useUserNames(decided.some(({ decision }) => decision!.decidedBy && decision!.decidedBy !== self))
  // The signed-in person, else the user name when the console can read it, else the id.
  const person = (id: string | null) => !id ? '' : id === self ? t('approval.you') : names.get(id) ?? id
  const reminded = nodes.filter((node) => node.reminders)
  if (!waitingNodeId && !decided.length && !reminded.length) return null
  const when = (value: string) => Number.isNaN(Date.parse(value)) ? value : new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value))
  return <div className="min-w-0 space-y-1 wrap-anywhere" data-testid="run-approvals">
    {waitingNodeId && <Text variant="body" tone="default" data-testid="run-approval-waiting">{t('approval.waiting', { node: waitingNodeId })}</Text>}
    {reminded.map(({ nodeId, reminders }) => <div key={nodeId} data-testid="run-approval-reminders">
      <Text variant="body" tone="default">{t('reminders.sent', { node: nodeId, count: reminders!.sent })}{reminders!.nextAt ? ` ${t('reminders.next', { time: when(reminders!.nextAt) })}` : ''}</Text>
      {reminders!.failed && <Text variant="body" tone="destructive">{t('reminders.failed', { node: nodeId })}</Text>}
    </div>)}
    {decided.map(({ nodeId, decision }) => {
      const values = Object.entries(decision!.values ?? {})
      return <div key={nodeId}>
        <Text variant="body" tone="default" data-testid="run-approval-decision">
          {t(`approval.${decision!.approved ? 'approved' : 'rejected'}${decision!.decidedBy ? '' : 'ByTimeLimit'}`, { node: nodeId, person: person(decision!.decidedBy), time: when(decision!.decidedAt) })}
        </Text>
        {values.length > 0 && <dl aria-label={t('approval.values', { node: nodeId })} className="min-w-0" data-testid="run-approval-values">
          {values.map(([name, value]) => {
            const field = decision!.fields?.find(entry => entry.name === name)
            return <div key={name} className="flex min-w-0 flex-wrap gap-x-2">
              <dt className="font-medium">{t('approval.valueLabel', { label: field?.label ?? name })}</dt>
              <dd className="min-w-0 whitespace-pre-wrap">{formatValue(field?.type, value, i18n.language, t('approval.yes'), t('approval.no'))}</dd>
            </div>
          })}
        </dl>}
      </div>
    })}
  </div>
}
