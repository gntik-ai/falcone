import { useId, useRef, useState } from 'react'
import { Alert, Badge, Button, Heading, Text } from '@gntik-ai/ui'
import { DeleteDialog } from '../deleteResource/DeleteDialog'
import { connectionName, flowsUsing, makeDefaultConnection, removeConnection, type Connection, type Provider } from './api'
import { useCopy } from './copy'
import { errorKey, failureOf, type Failure } from './failure'
import { focusRing, ProviderForm } from './ProviderForm'

type Target = { mode: 'default' } | { mode: 'add' } | { mode: 'edit'; connection: Connection }
// `flows` is undefined while they are read and null when they could not be.
type Removal = { connection: Connection; flows?: string[] | null }

export function Connections({ workspaceId, writable, provider, secrets, connections, onChanged }: {
  workspaceId: string; writable: boolean; provider: Provider | null; secrets: string[]; connections: Connection[]; onChanged: () => Promise<void>
}) {
  const { t, i18n } = useCopy()
  const heading = useId()
  const title = useRef<HTMLHeadingElement>(null)
  const [target, setTarget] = useState<Target>({ mode: 'default' })
  // Raised to start the form again from what is stored.
  const [version, setVersion] = useState(0)
  const [removal, setRemoval] = useState<Removal | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const reading = useRef(0)
  // Reads of the stored connections still under way. `own` is the form that saved, which already
  // holds what was stored and stays; any other form waits, so that it never starts from old values.
  const [refresh, setRefresh] = useState<{ count: number; own: number | null }>({ count: 0, own: null })
  const refreshing = refresh.count > 0
  async function reread(own: number | null = null) {
    setRefresh(({ count }) => ({ count: count + 1, own }))
    try { await onChanged() } finally { setRefresh((current) => ({ ...current, count: current.count - 1 })) }
  }
  const waiting = target.mode === 'default' && refreshing && refresh.own !== version
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' })

  const open = (next: Target) => { setDone(null); setFailure(null); setTarget(next); setVersion((value) => value + 1) }
  async function makeDefault(connection: Connection) {
    if (pending) return
    setPending(true); setDone(null); setFailure(null)
    try {
      await makeDefaultConnection(workspaceId, connection)
      // The form now stands for another connection: it starts again once that one has been read.
      const read = reread()
      open({ mode: 'default' })
      setDone(t('connections.defaultChanged', { name: connectionName(connection) }))
      await read
    } catch (cause) {
      setFailure(failureOf(cause))
    } finally { setPending(false) }
  }
  function askToRemove(connection: Connection) {
    const mine = ++reading.current
    setDone(null); setFailure(null); setRemoval({ connection })
    const answer = (flows: string[] | null) => { if (reading.current === mine) setRemoval((current) => current && { ...current, flows }) }
    flowsUsing(workspaceId, connection).then(answer, () => answer(null))
  }
  const impact = ({ connection, flows }: Removal) => [
    t('connections.removeImpact'),
    connection.isDefault ? t('connections.removeDefault') : '',
    flows === undefined ? t('connections.flowsReading') : flows === null ? t('connections.flowsUnknown')
      : flows.length ? t('connections.flowsUsing', { flows: list.format(flows) }) : t('connections.flowsNone'),
  ].filter(Boolean).join(' ')

  const action = (label: string, name: string, onClick: () => void, variant: 'secondary' | 'destructive' = 'secondary') =>
    <Button type="button" variant={variant} size="sm" loading={false} disabled={pending || refreshing} iconOnly={false} icon={undefined} trailingIcon={undefined}
      className={focusRing} aria-label={t(`connections.${label}Named`, { name })} onClick={onClick}>{t(`connections.${label}`)}</Button>

  return <section aria-labelledby={heading} className="min-w-0 space-y-4" data-testid="ai-connections">
    <Heading level={2} size="md" tone="default" id={heading} ref={title} tabIndex={-1}>{t('connections.title')}</Heading>
    {connections.length === 0 ? <Text as="p" variant="body" tone="muted">{t('connections.empty')}</Text>
      : <ul className="min-w-0 space-y-3">{connections.map((connection) => {
        const name = connectionName(connection)
        const secret = connection.secretRef?.workspaceSecret ?? connection.secretRef?.name
        return <li key={connection.connectionId} aria-label={name} className="min-w-0 space-y-2 rounded-lg border border-border p-3 wrap-anywhere">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Heading level={3} size="2xs" tone="default">{name}</Heading>
            {connection.isDefault && <Badge tone="info" variant="soft">{t('connections.default')}</Badge>}
          </div>
          <Text as="p" variant="supporting" tone="muted">{[
            connection.connectionId,
            t(`providerTypes.${connection.providerType}`, { defaultValue: connection.providerType ?? '' }),
            connection.endpoint,
            secret ? t('connections.secret', { name: secret }) : '',
            t('connections.models', { models: list.format(connection.allowedModels ?? []) }),
          ].filter(Boolean).join(' · ')}</Text>
          {writable && <div className="flex min-w-0 flex-wrap gap-2">
            {action('change', name, () => open({ mode: 'edit', connection }))}
            {!connection.isDefault && action('makeDefault', name, () => { void makeDefault(connection) })}
            {action('remove', name, () => askToRemove(connection), 'destructive')}
          </div>}
        </li>
      })}</ul>}
    {failure && <Alert tone="destructive" role="alert" title={t('connections.notChanged')} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={t(errorKey(failure))} />}
    <div aria-live="polite">{done && <Alert tone="success" role="status" title={undefined} actions={undefined} icon={undefined} onDismiss={undefined} dismissLabel="" description={done} />}</div>
    {writable && <>
      {connections.length > 0 && <Button type="button" variant="secondary" size="md" loading={false} disabled={false} iconOnly={false} icon={undefined} trailingIcon={undefined} className={focusRing}
        onClick={() => open(target.mode === 'add' ? { mode: 'default' } : { mode: 'add' })}>{t(target.mode === 'add' ? 'connections.cancel' : 'connections.add')}</Button>}
      <div className="min-w-0 max-w-2xl space-y-3">
        <Heading level={3} size="sm" tone="default">{target.mode === 'add' ? t('connections.addTitle') : target.mode === 'edit' ? t('connections.changeTitle', { name: connectionName(target.connection) }) : t('connections.defaultTitle')}</Heading>
        {waiting || (target.mode === 'default' && pending) ? <Text as="p" variant="body" tone="muted" role="status">{t('sectionLoading')}</Text>
          : <ProviderForm key={`${target.mode}:${version}`} workspaceId={workspaceId} mode={target.mode} secrets={secrets} onSaved={() => { void reread(version) }}
            provider={target.mode === 'edit' ? target.connection : target.mode === 'default' ? provider : null} />}
      </div>
    </>}
    {removal && <DeleteDialog name={connectionName(removal.connection)}
      copy={{ title: t('connections.removeTitle', { name: connectionName(removal.connection) }), impact: impact(removal), typedName: t('connections.removeTypedName', { name: connectionName(removal.connection) }),
        cancel: t('connections.cancel'), confirm: t('connections.remove'), pending: t('connections.removing') }}
      onDelete={() => removeConnection(workspaceId, removal.connection.connectionId)}
      errorMessage={(cause) => t(errorKey(failureOf(cause)))}
      onDeleted={() => { setDone(t('connections.removed', { name: connectionName(removal.connection) })); setRemoval(null); setTarget({ mode: 'default' }); setVersion((value) => value + 1); void reread() }}
      onClose={(stale) => { reading.current += 1; setRemoval(null); if (stale) void reread() }}
      finalFocus={() => title.current} />}
  </section>
}
