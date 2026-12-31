import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import i18n from '../src/i18n'
import { TriggerPanel } from '../src/pages/flowStarts/TriggerPanel'
import { formatStartTime } from '../src/pages/flowStarts/copy'
import { hasTriggerAliases, normalizeRunStatus } from '../src/pages/flowStarts/model'
import { parseYamlToFlow, serializeFlowToYaml } from '../src/pages/consoleFlowDesigner/yaml-serialiser'
import type { FlowDefinition } from '../src/pages/consoleFlowDesigner/flows'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
let writable = true
vi.mock('../src/shell/permissions', () => ({ usePermissions: () => ({ can: () => writable }) }))
vi.mock('../src/pages/flowStarts/api', () => ({ getTopics: vi.fn(async () => ({ items: [{ topicName: 'orders' }] })), previewSchedule: vi.fn(async () => ({ nextActionTimes: Array.from({ length: 5 }, (_, i) => `2027-01-01T${10 + i}:00:00Z`) })) }))
afterEach(() => { cleanup(); writable = true })
const definition: FlowDefinition = { apiVersion: 'v1.0', name: 'Starts', nodes: [], triggers: [{ kind: 'cron', schedule: '0 * * * *', options: { timezone: 'UTC', future: true }, custom: { keep: true } }, { kind: 'future', payload: 42 }] }
function Editor({ value = definition, yaml }: { value?: FlowDefinition; yaml?: string }) {
 const [current, setCurrent] = useState(value)
 return <><TriggerPanel workspaceId="Beta" flowId="f1" definition={current} yaml={yaml} onChange={setCurrent} /><output data-testid="definition">{JSON.stringify(current)}</output></>
}
for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Trigger panel preserves unknown data and reads and writes YAML in ${locale}`, async () => {
  await i18n.changeLanguage(locale); render(<Editor />)
  expect(screen.getByText(copy.manual)).toBeVisible()
  expect(screen.getByText(i18n.t('starts.unsupported', { ns: 'pages.console-flow-designer-page', name: 'future' }))).toBeVisible()
  fireEvent.change(screen.getByRole('textbox', { name: copy.schedule }), { target: { value: '15 * * * *' } })
  const saved = JSON.parse(screen.getByTestId('definition').textContent!)
  expect(parseYamlToFlow(serializeFlowToYaml(saved))).toEqual(saved)
  expect(saved.triggers[0]).toMatchObject({ schedule: '15 * * * *', custom: { keep: true }, options: { future: true } })
  expect(saved.triggers[1]).toEqual(definition.triggers![1])
 })
 test(`Schedules show server preview and retain timezone in ${locale}`, async () => {
  await i18n.changeLanguage(locale); render(<Editor />)
  fireEvent.click(screen.getByRole('button', { name: copy.preview }))
  expect(await screen.findByText(formatStartTime('2027-01-01T10:00:00Z', locale, 'UTC'))).toBeVisible()
  expect(screen.getAllByRole('listitem')).toHaveLength(5)
  expect(screen.getByRole('textbox', { name: copy.timezone })).toHaveValue('UTC')
 })
 test(`Events offer workspace topics and at most five field matches in ${locale}`, async () => {
  await i18n.changeLanguage(locale); render(<Editor value={{ ...definition, triggers: [{ kind: 'platform-event', topic: 'orders' }] }} />)
  expect(await screen.findByRole('combobox', { name: copy.topic })).toBeVisible()
  for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: copy.addMatch }))
  expect(screen.getAllByRole('textbox', { name: copy.field })).toHaveLength(5)
  expect(screen.queryByRole('button', { name: copy.addMatch })).toBeNull()
 })
 test(`Read-only settings have a reason and no action buttons in ${locale}`, async () => {
  await i18n.changeLanguage(locale); writable = false; render(<Editor />)
  expect(screen.getByText(copy.readonly)).toBeVisible()
  expect(within(screen.getByRole('region', { name: copy.title })).queryByRole('button')).toBeNull()
  expect(screen.getByRole('textbox', { name: copy.schedule })).toBeDisabled()
 })
 test(`YAML aliases are named and left untouched in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  const yaml = 'triggers:\n  - &start\n    kind: cron\n    schedule: "0 * * * *"\n  - *start\n'
  expect(hasTriggerAliases(yaml)).toBe(true)
  render(<Editor yaml={yaml} />)
  expect(screen.getByText(i18n.t('starts.unsupported', { ns: 'pages.console-flow-designer-page', name: copy.aliases }))).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
 })
}
test('Run statuses normalize engine spelling before translation', () => {
 expect(['COMPLETED', 'Completed'].map(normalizeRunStatus)).toEqual(['Completed', 'Completed'])
 expect(['TIMED_OUT', 'TimedOut'].map(normalizeRunStatus)).toEqual(['TimedOut', 'TimedOut'])
})

test('Recursive YAML trigger aliases can be serialized without overflowing', () => {
 const parsed = parseYamlToFlow('apiVersion: v1.0\nname: alias\nnodes: []\ntriggers:\n  - &start\n    kind: future\n    self: *start\n')
 expect(() => serializeFlowToYaml(parsed)).not.toThrow()
 expect(hasTriggerAliases(serializeFlowToYaml(parsed))).toBe(true)
})

test('Anchored trigger source keeps its original anchor names and comments during canvas serialization', () => {
 const yaml = 'apiVersion: v1.0\nname: alias\nnodes: []\ntriggers:\n  - &start # retain this comment\n    kind: cron\n    schedule: "0 * * * *"\n  - *start\n'
 const parsed = parseYamlToFlow(yaml)
 const serialized = serializeFlowToYaml({ ...parsed, name: 'changed' }, yaml)
 expect(serialized).toContain('&start')
 expect(serialized).toContain(yaml.slice(yaml.indexOf('triggers:')))
 expect(parseYamlToFlow(serialized).triggers).toEqual(parsed.triggers)
 expect(parseYamlToFlow(serialized).name).toBe('changed')
})

test.each(['en', 'es'] as const)('Schedule server errors appear at the matching field in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={definition} onChange={() => {}} errors={[{ code: 'FLW-E007', nodeId: 'triggers[0]', message: 'Invalid time zone specified: invalid-zone' }]} />)
 expect(screen.getByRole('textbox', { name: copy.timezone })).toHaveAttribute('aria-invalid', 'true')
 expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveAttribute('aria-invalid', 'false')
 expect(screen.getAllByRole('alert')[0]).toHaveTextContent(copy.timezoneError)
})

test.each(['en', 'es'] as const)('Schedule choices write cron and preserve additional options in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<Editor />)
 const choice = screen.getByRole('combobox', { name: copy.preset })
 choice.focus(); fireEvent.keyDown(choice, { key: 'Enter' })
 if (!screen.queryByRole('option', { name: copy.weekly })) fireEvent.click(choice)
 const weekly = await screen.findByRole('option', { name: copy.weekly })
 fireEvent.pointerDown(weekly); fireEvent.click(weekly)
 expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveValue('0 9 * * 1')
 fireEvent.change(screen.getByLabelText(copy.time), { target: { value: '14:30' } })
 expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveValue('30 14 * * 1')
 const value = JSON.parse(screen.getByTestId('definition').textContent!)
 expect(value.triggers[0].options.future).toBe(true)
})

test('Trigger aliases to anchors outside triggers stay resolvable', () => {
 const yaml = 'apiVersion: v1.0\nname: alias\ninputs: &defaults\n  schedule: "0 * * * *"\n  kind: cron\ntriggers:\n  - *defaults\nnodes: []\n'
 const parsed = parseYamlToFlow(yaml)
 const serialized = serializeFlowToYaml({ ...parsed, name: 'changed' }, yaml)
 expect(parseYamlToFlow(serialized).triggers).toEqual(parsed.triggers)
 expect(serialized).toContain('&defaults')
 expect(serialized).toContain('*defaults')
})

 test('Stored aliased starts cannot overwrite replacement starts on reload', () => {
 const source = 'triggers:\n  - &start {kind: cron, schedule: "0 * * * *"}\n  - *start\n'
 const next = { ...definition, triggers: [{ kind: 'webhook', path: 'replacement' }] }
 expect(parseYamlToFlow(serializeFlowToYaml(next, source))).toEqual(next)
 })
 test('Editing a field holding an anchor never silently discards the edit', () => {
 const source = 'inputs: &defaults {kind: cron, schedule: "0 * * * *"}\ntriggers: [*defaults]\n'
 const next = { ...parseYamlToFlow(source), inputs: { changed: { type: 'string' } } }
 expect(parseYamlToFlow(serializeFlowToYaml(next, source))).toEqual(next)
 })
 test.each(['en', 'es'] as const)('Temporal schedule additions omit native timezone in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 const onChange = vi.fn()
 render(<TriggerPanel nativeFlow={false} workspaceId="Beta" flowId="f1" definition={{ ...definition, triggers: [] }} onChange={onChange} />)
 fireEvent.click(screen.getByRole('button', { name: `${copy.add}: ${copy.cron}` }))
 expect(onChange.mock.calls[0][0].triggers[0]).toEqual({kind:'cron', schedule:'0 * * * *'})
 })

test.each(['en', 'es'] as const)('Duplicate match names retain both rows and invalid JSON retains the saved value in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<Editor value={{ ...definition, triggers: [{ kind: 'platform-event', topic: 'orders', filter: { type: 'a', field: 'b' } }] }} />)
 const names = screen.getAllByRole('textbox', { name: copy.field })
 fireEvent.change(names[1], { target: { value: 'type' } })
 expect(names[1]).toHaveAttribute('aria-invalid', 'true')
 expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].filter).toEqual({ type: 'a', field: 'b' })
 fireEvent.change(names[1], { target: { value: 'typeId' } })
 expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].filter).toEqual({ type: 'a', typeId: 'b' })
 const values = screen.getAllByRole('textbox', { name: copy.value })
 fireEvent.change(values[1], { target: { value: 'invalid' } })
 expect(values[1]).toHaveAttribute('aria-invalid', 'true')
 fireEvent.change(values[1], { target: { value: '42' } })
 expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].filter.typeId).toBe(42)
})
test.each(['en', 'es'] as const)('Real semantic errors identify cron and address fields without confusing trigger ten in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={{ ...definition, triggers: [{ kind: 'cron', schedule: 'bad' }, { kind: 'webhook', path: 'duplicate' }] }} onChange={() => {}} errors={[{ code: 'FLW-E007', nodeId: 'triggers[0]', message: 'Invalid cron' }, { code: 'WEBHOOK_PATH_DUPLICATE', nodeId: 'triggers[1]', message: 'Duplicate path' }, { code: 'FLW-E007', nodeId: 'triggers[10]', message: 'Invalid cron' }]} />)
 expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveAttribute('aria-invalid', 'true')
 expect(screen.getByRole('textbox', { name: copy.path })).toHaveAttribute('aria-invalid', 'true')
 expect(screen.getByRole('textbox', { name: copy.path })).toHaveAccessibleDescription(copy.pathError)
})
test.each(['en', 'es'] as const)('Removing an earlier start retains the remaining cron controls in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<Editor value={{ ...definition, triggers: [{ kind: 'cron', schedule: '0 9 * * 1' }, { kind: 'cron', schedule: '15 * * * *' }] }} />)
 expect(screen.getByLabelText(copy.time)).toHaveValue('09:00')
 fireEvent.click(screen.getAllByRole('button', { name: copy.remove })[0])
 expect(screen.queryByLabelText(copy.time)).toBeNull()
 expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveValue('15 * * * *')
})

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test.each([
  ['*/7 * * * *', copy.minutes], ['0 * * * *', copy.hourly], ['30 14 * * *', copy.daily],
  ['30 14 * * 1-5', copy.weekdays], ['30 14 * * 2', copy.weekly], ['15 * * * *', copy.custom],
 ])(`Saved cron %s reads its simple choice in ${locale}`, async (schedule, label) => {
  await i18n.changeLanguage(locale)
  render(<Editor value={{ ...definition, triggers: [{ kind: 'cron', schedule }] }} />)
  expect(screen.getByRole('combobox', { name: copy.preset })).toHaveTextContent(label)
 })
 test(`Choosing a workspace topic updates the saved event start in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<Editor value={{ ...definition, triggers: [{ kind: 'platform-event', topic: '' }] }} />)
  const select = screen.getByRole('combobox', { name: copy.topic })
  fireEvent.click(select)
  const option = await screen.findByRole('option', { name: 'orders' })
  fireEvent.pointerDown(option); fireEvent.click(option)
  expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].topic).toBe('orders')
 })
 test(`Event server errors describe the topic and matches in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={{ ...definition, triggers: [{ kind: 'platform-event', topic: '', filter: { field: 'a' } }] }} onChange={() => {}} errors={[{ code: 'INVALID_EVENT_TOPIC', message: 'Workspace topic not found' }, { code: 'INVALID_EVENT_FILTER', message: 'Invalid filter' }]} />)
  expect(screen.getByRole('combobox', { name: copy.topic })).toHaveAccessibleDescription(copy.topicError)
  expect(screen.getByRole('textbox', { name: copy.value })).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByRole('textbox', { name: copy.value })).toHaveAccessibleDescription(copy.filterError)
 })
}

test('YAML round trips retain the focused trigger field while typing', async () => {
 await i18n.changeLanguage('en')
 function RoundTripEditor() {
  const [current, setCurrent] = useState(definition)
  return <TriggerPanel workspaceId="Beta" flowId="f1" definition={current} onChange={value => setCurrent(parseYamlToFlow(serializeFlowToYaml(value)))} />
 }
 render(<RoundTripEditor />)
 const input = screen.getByRole('textbox', { name: en.starts.schedule })
 input.focus()
 fireEvent.change(input, { target: { value: '15 * * * *' } })
 expect(screen.getByRole('textbox', { name: en.starts.schedule })).toBe(input)
 expect(input).toHaveFocus()
})

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test(`Schedule text remains editable until blur in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<Editor value={{ ...definition, triggers: [{ kind: 'cron', schedule: '*/5 * * * *', options: { timezone: 'UTC' } }] }} />)
  const zone = screen.getByRole('textbox', { name: copy.timezone })
  fireEvent.change(zone, { target: { value: '' } }); expect(zone).toHaveValue('')
  fireEvent.change(zone, { target: { value: 'Europe/Madrid' } }); fireEvent.blur(zone)
  expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].options.timezone).toBe('Europe/Madrid')
  const interval = screen.getByRole('spinbutton', { name: copy.interval })
  fireEvent.change(interval, { target: { value: '' } }); expect(interval).toHaveValue(null)
  fireEvent.change(interval, { target: { value: '30' } }); fireEvent.blur(interval)
  expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].schedule).toBe('*/30 * * * *')
 })
 test(`Uneditable option errors name the YAML option once in ${locale}`, async () => {
  await i18n.changeLanguage(locale)
  render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={definition} onChange={() => {}} errors={[{ code: 'FLW-E007', nodeId: 'triggers[0]', message: 'catchupWindow must be a positive duration of at most 1 hour' }]} />)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert')).toHaveTextContent('catchupWindow')
  expect(screen.getByRole('textbox', { name: copy.schedule })).toHaveAttribute('aria-invalid', 'false')
 })
 test(`Schedule times name the selected zone in ${locale}`, () => {
  expect(formatStartTime('2027-01-01T08:00:00Z', locale, 'Europe/Madrid')).toMatch(/9:00.*Europe\/Madrid/)
 })
}

for (const [locale, copy] of [['en', en.starts], ['es', es.starts]] as const) {
 test.each(['0 9 * * 1,3,5', '0 9 * * SUN', '0 9 * * 6-7', '0 9 * * MON-FRI', '0 9 * * 7', '90 3 * * *', '0 24 * * 1'])(`Complex or invalid cron %s stays custom and unchanged in ${locale}`, async schedule => {
  await i18n.changeLanguage(locale)
  render(<Editor value={{ ...definition, triggers: [{ kind: 'cron', schedule }] }} />)
  expect(screen.getByRole('combobox', { name: copy.preset })).toHaveTextContent(copy.custom)
  expect(screen.queryByLabelText(copy.time)).toBeNull()
  fireEvent.change(screen.getByRole('textbox', { name: copy.timezone }), { target: { value: 'Europe/Madrid' } })
  fireEvent.blur(screen.getByRole('textbox', { name: copy.timezone }))
  expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers[0].schedule).toBe(schedule)
 })
}

test.each(['en', 'es'] as const)('Unedited schedule fields preserve the definition and server errors in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 for (const schedule of ['17 3 * * *', '*/5 * * * *']) {
  const value: FlowDefinition = { ...definition, triggers: [{ kind: 'cron', schedule }] }
  const original = JSON.stringify(value)
  const onChange = vi.fn()
  const view = render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={value} onChange={onChange} errors={[{ code: 'FLW-E007', nodeId: 'triggers[0]', message: 'Invalid time zone specified: invalid-zone' }]} />)
  const timezone = screen.getByRole('textbox', { name: copy.timezone })
  fireEvent.focus(timezone); fireEvent.blur(timezone)
  const interval = screen.queryByRole('spinbutton', { name: copy.interval })
  if (interval) { fireEvent.focus(interval); fireEvent.blur(interval) }
  expect(onChange).not.toHaveBeenCalled()
  expect(JSON.stringify(value)).toBe(original)
  expect(timezone).toHaveAttribute('aria-invalid', 'true')
  view.unmount()
 }
})


test.each(['en', 'es'] as const)('Address names reuse the first free name after removal in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 render(<Editor value={{ ...definition, triggers: [{ kind: 'webhook', path: 'hook-1' }, { kind: 'webhook', path: 'hook-2' }] }} />)
 fireEvent.click(screen.getAllByRole('button', { name: copy.remove })[0])
 fireEvent.click(screen.getByRole('button', { name: `${copy.add}: ${copy.webhook}` }))
 expect(JSON.parse(screen.getByTestId('definition').textContent!).triggers.map((trigger: { path: string }) => trigger.path)).toEqual(['hook-2', 'hook-1'])
})

test.each(['en', 'es'] as const)('Topic changes discard a controlled stale match draft in %s', async locale => {
 await i18n.changeLanguage(locale)
 const copy = locale === 'en' ? en.starts : es.starts
 const onChange = vi.fn(), onDraftsChange = vi.fn()
 const initial = { ...definition, triggers: [{ kind: 'platform-event', topic: '', filter: { status: 'old' } }] }
 const view = render(<TriggerPanel workspaceId="Beta" flowId="f1" definition={initial} drafts={{}} onDraftsChange={onDraftsChange} onChange={onChange} />)
 fireEvent.change(screen.getByRole('textbox', { name: copy.value }), { target: { value: '{' } })
 const staleDrafts = onDraftsChange.mock.calls[0][0]
 const updated = { ...initial, triggers: [{ ...initial.triggers[0], filter: { status: 'fromyaml' } }] }
 view.rerender(<TriggerPanel workspaceId="Beta" flowId="f1" definition={updated} drafts={staleDrafts} onDraftsChange={onDraftsChange} onChange={onChange} />)
 expect(screen.getByRole('textbox', { name: copy.value })).toHaveValue('"fromyaml"')
 onDraftsChange.mockClear()
 fireEvent.click(screen.getByRole('combobox', { name: copy.topic }))
 const option = await screen.findByRole('option', { name: 'orders' })
 fireEvent.pointerDown(option); fireEvent.click(option)
 expect(onDraftsChange).toHaveBeenLastCalledWith({})
 expect(onChange.mock.calls[0][0].triggers[0]).toMatchObject({ topic: 'orders', filter: { status: 'fromyaml' } })
})
