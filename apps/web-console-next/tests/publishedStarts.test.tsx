import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import { getHooks, getSchedule } from '../src/pages/flowStarts/api'
import { PublishedStarts } from '../src/pages/flowStarts/PublishedStarts'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
const state = vi.hoisted(() => ({ writable: true, paused: false, changeHook: vi.fn(), setSchedulePaused: vi.fn() }))
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: () => state.writable }) }))
vi.mock('@in-falcone/console-api/session', () => ({ requestConsoleSessionJson: vi.fn(async () => ({ status: 'TIMED_OUT' })) }))
vi.mock('../src/pages/flowStarts/api', () => ({
 flowBase: () => '/flow', getSchedule: vi.fn(async () => ({ paused: state.paused, cron: ['0 * * * *'], nextActionTimes: ['next'], starts: [
 { triggerId: 'schedule1', kind: 'cron', schedule: '0 * * * *', paused: state.paused, nextActionTimes: ['2027-01-01T10:00:00Z'], lastExecutionId: 'run1' },
 { triggerId: 'schedule2', kind: 'cron', schedule: '30 * * * *', paused: true, nextActionTimes: ['never-show-paused'] },
 { triggerId: 'event1', kind: 'platform-event', topic: 'orders', paused: state.paused, lastExecutionId: 'event-run1' },
 { triggerId: 'event2', kind: 'platform-event', topic: 'invoices', paused: false }
 ] })), getHooks: vi.fn(async () => ({ items: [{ hookId: 'hook1', triggerId: 'address1', address: '/v1/flow-hooks/address1', paused: false, lastExecutionId: 'hook-run1' }, { hookId: 'hook2', triggerId: 'address2', address: '/v1/flow-hooks/address2', paused: true }] })),
 changeHook: state.changeHook, setSchedulePaused: state.setSchedulePaused
}))
afterEach(() => { cleanup(); state.writable = true; state.paused = false; vi.clearAllMocks() })
for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Each configured start has its own state and run link in ${locale}`, async () => {
  await i18n.changeLanguage(locale); render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  expect(await screen.findByText(/^.* · 0 \* \* \* \* ·.*$/)).toBeVisible()
  expect(screen.getAllByRole('listitem')).toHaveLength(6)
  expect(screen.queryByText('never-show-paused')).toBeNull()
  expect(screen.getByText(i18n.t('starts.waiting', { ns: 'pages.console-flow-designer-page', topic: 'orders' }))).toBeVisible()
  expect(await screen.findByRole('link', { name: `run1 · ${copy.status.TimedOut}` })).toHaveAttribute('href', '/console/flows/f1/runs/run1')
  fireEvent.click(screen.getAllByRole('button', { name: `${copy.pause}: ${copy.allStarts}` })[0])
  expect(state.setSchedulePaused).toHaveBeenCalledWith('Beta', 'f1', true)
 })
 test(`Signed address secret is shown once and rotation needs confirmation in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  state.changeHook.mockResolvedValue({ secret: 'generated-in-response' })
  const view = render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'disclosed-in-response' }]} />)
  await screen.findAllByRole('button', { name: copy.newSecret })
  expect(screen.getByText(copy.secretOnce)).toBeVisible()
  expect(screen.getByText('disclosed-in-response')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: copy.dismiss }))
  expect(screen.queryByText('disclosed-in-response')).toBeNull()
  view.rerender(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'disclosed-in-response' }]} />)
  expect(screen.queryByText('disclosed-in-response')).toBeNull()
  fireEvent.click(screen.getAllByRole('button', { name: copy.newSecret })[0])
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).getByText(copy.confirmSecret)).toBeVisible()
  expect(state.changeHook).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: copy.confirm }))
  expect(await screen.findByText('generated-in-response')).toBeVisible()
  expect(state.changeHook).toHaveBeenCalledWith('Beta', 'f1', 'hook1', 'rotate-secret')
 })
 test(`Dismissing a newly committed secret before passive effects persists in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  let resolveHooks!: (value: Awaited<ReturnType<typeof getHooks>>) => void
  vi.mocked(getHooks).mockImplementationOnce(() => new Promise(resolve => { resolveHooks = resolve }))
  const view = render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'disclosed-in-response' }]} />)
  let dismissed = false
  const observer = new MutationObserver(() => {
   const row = Array.from(view.container.querySelectorAll('li')).find(item => item.textContent?.includes('address1'))
   const dismiss = row && within(row).queryByRole('button', { name: copy.dismiss })
   if (dismiss) {
    observer.disconnect()
    dismissed = true
    dismiss.click()
   }
  })
  observer.observe(view.container, { childList: true, subtree: true })
  try {
   resolveHooks({ items: [{ hookId: 'hook1', triggerId: 'address1', address: '/v1/flow-hooks/address1', paused: false }] })
   await new Promise(resolve => setTimeout(resolve, 50))
   await act(async () => {})
   expect(dismissed).toBe(true)
   expect(screen.queryByText('disclosed-in-response')).toBeNull()
  } finally { observer.disconnect() }
 })
 test(`An existing row shows a newly disclosed secret in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  const view = render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  await screen.findAllByRole('button', { name: copy.newSecret })
  view.rerender(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'newly-disclosed' }]} />)
  expect(screen.getByText('newly-disclosed')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: copy.dismiss }))
  expect(screen.queryByText('newly-disclosed')).toBeNull()
  view.rerender(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'another-disclosure' }]} />)
  expect(screen.getByText('another-disclosure')).toBeVisible()
 })
 test(`Published starts expose settings but no buttons to readers in ${locale}`, async () => {
  await i18n.changeLanguage(locale); state.writable = false
  render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  expect(await screen.findByText(/^.* · 0 \* \* \* \* ·.*$/)).toBeVisible()
  expect(screen.getByText(copy.readonly)).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
 })
}

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Schedule Resume and signed address Pause and Resume explain their scope in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  expect(await screen.findByText(copy.allStarts)).toBeVisible()
  fireEvent.click(screen.getAllByRole('button', { name: `${copy.resume}: ${copy.allStarts}` })[0])
  expect(state.setSchedulePaused).toHaveBeenCalledWith('Beta', 'f1', false)
  fireEvent.click(screen.getByRole('button', { name: copy.pause }))
  expect(state.changeHook).toHaveBeenCalledWith('Beta', 'f1', 'hook1', 'pause')
  fireEvent.click(screen.getByRole('button', { name: copy.resume }))
  expect(state.changeHook).toHaveBeenCalledWith('Beta', 'f1', 'hook2', 'resume')
 })
 test(`Removed schedules disappear after refresh in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  const view = render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  await screen.findByText(copy.allStarts)
  vi.mocked(getSchedule).mockRejectedValueOnce({ status: 404 })
  view.rerender(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={2} />)
  await waitFor(() => expect(screen.queryByText(copy.allStarts)).toBeNull())
 })
 test(`Signed address copy confirms success and reports failure, with a complete signing example in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  const buttons = await screen.findAllByRole('button', { name: copy.copy })
  fireEvent.click(buttons[0])
  expect(await screen.findByText(copy.copied)).toBeVisible()
  expect(writeText).toHaveBeenCalledWith(new URL('/v1/flow-hooks/address1', window.location.origin).href)
  writeText.mockRejectedValueOnce(new Error('Denied'))
  fireEvent.click(buttons[1])
  expect(await screen.findByText(copy.copyFailed)).toBeVisible()
  const example = screen.getAllByText(/X-Falcone-Timestamp/)[0].textContent!
  expect(example).toContain('X-Falcone-Signature-V2')
  expect(example).toContain('"$timestamp" "$delivery" "$body"')
  expect(example).toContain("printf '%s.%s.%s'")
 })
}

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Disclosed address survives a failed settings read and supports retry in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  vi.mocked(getHooks).mockRejectedValueOnce(new Error('Unavailable'))
  render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'disclosed-in-response' }]} />)
  expect(await screen.findByText(copy.error)).toBeVisible()
  expect(screen.getByText('disclosed-in-response')).toBeVisible()
  expect(screen.getByText('/v1/flow-hooks/address1')).toBeVisible()
  let resolveHooks!: (value: Awaited<ReturnType<typeof getHooks>>) => void
  vi.mocked(getHooks).mockImplementationOnce(() => new Promise(resolve => { resolveHooks = resolve }))
  fireEvent.click(screen.getByRole('button', { name: copy.retry }))
  await waitFor(() => expect(screen.queryByText(copy.error)).toBeNull())
  expect(screen.getByText('disclosed-in-response')).toBeVisible()
  await act(async () => resolveHooks({ items: [{ hookId: 'hook1', triggerId: 'address1', address: '/v1/flow-hooks/address1', paused: false }] }))
  expect(screen.getAllByText('disclosed-in-response')).toHaveLength(1)
  expect(screen.queryByText('/v1/flow-hooks/address1')).toBeNull()
 })
}

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Disclosed address survives another failed retry and dismissal persists when its row loads in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  vi.mocked(getHooks).mockRejectedValueOnce(new Error('Unavailable')).mockRejectedValueOnce(new Error('Still unavailable'))
  render(<PublishedStarts workspaceId="Beta" flowId="f1" publishedVersion={1} publishedHooks={[{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'disclosed-in-response' }]} />)
  await screen.findByText(copy.error)
  fireEvent.click(screen.getByRole('button', { name: copy.retry }))
  expect(await screen.findByText(copy.error)).toBeVisible()
  expect(screen.getByText('disclosed-in-response')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: copy.dismiss }))
  expect(screen.queryByText('disclosed-in-response')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: copy.retry }))
  await screen.findAllByRole('button', { name: copy.newSecret })
  expect(screen.queryByText('disclosed-in-response')).toBeNull()
 })
}

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Compact starts show loading and one control with result links in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<PublishedStarts compact publishedTriggerKinds={['cron', 'platform-event', 'webhook']} workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  expect(screen.getByRole('status')).toHaveTextContent(copy.loading)
  expect(screen.queryByText(copy.manualSummary)).toBeNull()
  await screen.findByText(/orders/)
  expect(screen.getAllByRole('button', { name: `${copy.pause}: ${copy.allStarts}` })).toHaveLength(1)
  expect(screen.queryByText(copy.newSecret)).toBeNull()
  expect(screen.queryByText(copy.example)).toBeNull()
  expect(screen.queryByText('/v1/flow-hooks/address1')).toBeNull()
  const link = await screen.findAllByRole('link', { name: copy.status.TimedOut })
  expect(link[0]).toHaveAttribute('title', 'run1')
 })
 test(`Compact viewers can read starts without a pause control in ${locale}`, async () => {
  state.writable = false
  await i18n.changeLanguage(locale)
  render(<PublishedStarts compact publishedTriggerKinds={['cron']} workspaceId="Beta" flowId="f1" publishedVersion={1} />)
  await screen.findByText(/orders/)
  expect(screen.queryAllByRole('button')).toHaveLength(0)
  expect(getHooks).not.toHaveBeenCalled()
 })
}

test('Compact webhook-only flows do not request schedules', async () => {
 render(<PublishedStarts compact publishedTriggerKinds={['webhook']} workspaceId="Beta" flowId="f1" publishedVersion={1} />)
 await screen.findAllByRole('link')
 expect(getSchedule).not.toHaveBeenCalled()
})

test('Compact failed settings do not claim the flow starts only by hand', async () => {
 vi.mocked(getSchedule).mockRejectedValueOnce(new Error('Unavailable'))
 await i18n.changeLanguage('en')
 render(<PublishedStarts compact publishedTriggerKinds={['cron']} workspaceId="Beta" flowId="f1" publishedVersion={1} />)
 await screen.findByRole('alert')
 expect(screen.queryByText(en.starts.manualSummary)).toBeNull()
})

test.each(['en', 'es'])('Compact run results show loading until the status resolves in %s', async locale => {
 await i18n.changeLanguage(locale)
 let resolveStatus!: (value: { status: string }) => void
 vi.mocked(requestConsoleSessionJson).mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve }))
 render(<PublishedStarts compact publishedTriggerKinds={['cron']} workspaceId="Beta" flowId="f1" publishedVersion={1} />)
 const link = await screen.findByRole('link', { name: i18n.t('starts.loading', { ns: 'pages.console-flow-designer-page' }) })
 expect(link).toHaveAttribute('title', 'run1')
 await act(async () => resolveStatus({ status: 'TIMED_OUT' }))
 expect(link).toHaveTextContent(i18n.t('starts.status.TimedOut', { ns: 'pages.console-flow-designer-page' }))
})
