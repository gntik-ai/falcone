import { isAlias, isNode, parseDocument, visit } from 'yaml'

export interface FlowTrigger {
  kind: string
  schedule?: string
  path?: string
  topic?: string
  eventType?: string
  filter?: Record<string, unknown>
  options?: { timezone?: string; [key: string]: unknown }
  [key: string]: unknown
}

// Alias-linked values must be edited in YAML; replacing a shared object can change another start.
export function hasTriggerAliases(yaml: string): boolean {
  try {
    const document = parseDocument(yaml)
    let found = false
    const triggers = document.get('triggers', true)
    if (isNode(triggers)) visit(triggers, { Node(_key, node) { if (isAlias(node) || ('anchor' in node && node.anchor)) found = true } })
    return found
  } catch { return true }
}
export function editableTrigger(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const trigger = value as FlowTrigger
  return ['cron', 'webhook', 'platform-event'].includes(trigger.kind) &&
    (trigger.schedule === undefined || typeof trigger.schedule === 'string') &&
    (trigger.path === undefined || typeof trigger.path === 'string') &&
    (trigger.topic === undefined || typeof trigger.topic === 'string') &&
    (trigger.eventType === undefined || typeof trigger.eventType === 'string') &&
    (trigger.options === undefined || (trigger.options !== null && typeof trigger.options === 'object' && !Array.isArray(trigger.options))) &&
    (trigger.kind !== 'platform-event' || !trigger.filter || (typeof trigger.filter === 'object' && !Array.isArray(trigger.filter) && Object.keys(trigger.filter).length <= 5))
}
export function normalizeRunStatus(value?: string | null): string {
  const key = value?.replace(/[_ -]/g, '').toLowerCase()
  return ({ running: 'Running', completed: 'Completed', failed: 'Failed', canceled: 'Canceled', cancelled: 'Canceled', terminated: 'Terminated', timedout: 'TimedOut' } as Record<string, string>)[key ?? ''] ?? 'unknown'
}
export function presetCron(preset: string, minutes: number, time: string, weekday: string): string {
  const [hour = '0', minute = '0'] = time.split(':').map(value => String(Number(value)))
  return ({ minutes: `*/${minutes} * * * *`, hourly: '0 * * * *', daily: `${minute} ${hour} * * *`, weekdays: `${minute} ${hour} * * 1-5`, weekly: `${minute} ${hour} * * ${weekday}` } as Record<string, string>)[preset] ?? '0 * * * *'
}

export function readPreset(cron: string) {
  const result = { preset: 'custom', minutes: 5, time: '09:00', weekday: '1' }
  const parts = cron.split(' ')
  for (const preset of ['hourly', 'minutes', 'daily', 'weekdays', 'weekly']) {
    const minutes = Number(parts[0]?.replace('*/', ''))
    const time = `${String(parts[1]).padStart(2, '0')}:${String(parts[0]).padStart(2, '0')}`
    const weekday = parts[4]
    if (['daily', 'weekdays', 'weekly'].includes(preset) && (!/^(?:[0-9]|[1-5][0-9])$/.test(parts[0]) || !/^(?:[0-9]|1[0-9]|2[0-3])$/.test(parts[1]))) continue
    if (preset === 'weekly' && !/^[0-6]$/.test(weekday)) continue
    if (presetCron(preset, minutes, time, weekday) === cron) return { preset, minutes: preset === 'minutes' ? minutes : 5, time: preset === 'hourly' || preset === 'minutes' ? '09:00' : time, weekday: /^\d$/.test(weekday) ? weekday : '1' }
  }
  return result
}
