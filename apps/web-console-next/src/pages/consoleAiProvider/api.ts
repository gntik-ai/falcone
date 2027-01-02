// AI connections, spending limit and prices of a workspace. Only the NAME of a workspace secret travels here: no method
// sends or reads a key.
import { requestConsoleSessionJson } from '@in-falcone/console-api/session'
import type { JsonValue } from '@in-falcone/console-api/http'
import { listSecrets, readSecretName } from '../consoleWorkspaceSecrets/api'

export const PROVIDER_TYPES = ['openai', 'openai-compatible', 'openai-responses', 'anthropic', 'gemini'] as const

export interface Provider {
  providerType?: string
  endpoint?: string
  // Either a workspace secret, or an operator-provisioned environment reference set through the API.
  secretRef?: { workspaceSecret?: string; name?: string }
  // Present when the provider was configured through the API with OAuth or a workload identity.
  auth?: { mode?: string }
  allowedModels?: string[]
  defaultModel?: string
}

export interface ProviderInput {
  providerType: string
  endpoint: string
  secretRef: { workspaceSecret: string }
  allowedModels: string[]
  defaultModel: string
}

const providerUrl = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/llm-provider`

export async function readProvider(workspaceId: string): Promise<Provider | null> {
  try {
    return await requestConsoleSessionJson<Provider>(providerUrl(workspaceId), {})
  } catch (error) {
    // Only this code means "none yet"; any other 404 is a failure to read.
    if ((error as { code?: string }).code === 'LLM_PROVIDER_NOT_FOUND') return null
    throw error
  }
}

export function saveProvider(workspaceId: string, input: ProviderInput) {
  return requestConsoleSessionJson<Provider>(providerUrl(workspaceId), { method: 'PUT', body: input as unknown as JsonValue })
}

export async function readSecretNames(workspaceId: string): Promise<string[]> {
  const names: string[] = []
  const seen = new Set<string>()
  let after: string | null = null
  do {
    const collection: Awaited<ReturnType<typeof listSecrets>> = await listSecrets(workspaceId, after)
    names.push(...(Array.isArray(collection?.items) ? collection.items.map(readSecretName) : []))
    after = collection?.page?.nextCursor || null
    if (after && seen.has(after)) break
    if (after) seen.add(after)
  } while (after)
  return names.filter(Boolean)
}

export const parseModels = (text: string) => [...new Set(text.split(/[\n,]/).map((item) => item.trim()).filter(Boolean))]

export function isHttpsUrl(value: string) {
  try { return new URL(value).protocol === 'https:' } catch { return false }
}

export interface Connection extends Provider {
  connectionId: string
  displayName?: string | null
  isDefault?: boolean
}
export type ConnectionInput = Omit<ProviderInput, 'secretRef'> & {
  secretRef?: Provider['secretRef']
  auth?: Provider['auth']
  displayName?: string | null
  isDefault?: boolean
}

const connectionsUrl = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/llm-providers`
const connectionUrl = (workspaceId: string, connectionId: string) => `${connectionsUrl(workspaceId)}/${encodeURIComponent(connectionId)}`
const usageUrl = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/llm-usage`
const body = (value: unknown) => value as JsonValue

export const connectionName = (connection: Connection) => connection.displayName || connection.connectionId

export async function listConnections(workspaceId: string): Promise<Connection[]> {
  const response = await requestConsoleSessionJson<{ items?: Connection[] }>(connectionsUrl(workspaceId), {})
  return response?.items ?? []
}
export function createConnection(workspaceId: string, input: ConnectionInput & { connectionId: string }) {
  return requestConsoleSessionJson<Connection>(connectionsUrl(workspaceId), { method: 'POST', body: body(input) })
}
export function replaceConnection(workspaceId: string, connectionId: string, input: ConnectionInput) {
  return requestConsoleSessionJson<Connection>(connectionUrl(workspaceId, connectionId), { method: 'PUT', body: body(input) })
}
// The API replaces the whole record, so everything stored is sent back with the new mark.
export function makeDefaultConnection(workspaceId: string, connection: Connection) {
  const { connectionId, displayName, providerType, endpoint, secretRef, auth, allowedModels, defaultModel } = connection
  return replaceConnection(workspaceId, connectionId, {
    displayName, providerType: providerType ?? '', endpoint: endpoint ?? '', secretRef, auth,
    allowedModels: allowedModels ?? [], defaultModel: defaultModel ?? '', isDefault: true,
  })
}
export function removeConnection(workspaceId: string, connectionId: string) {
  return requestConsoleSessionJson(connectionUrl(workspaceId, connectionId), { method: 'DELETE' })
}

// Amounts are millionths of the currency unit, as decimal strings.
export interface Budget { currency: string; limitMicros: string }
export interface Price { providerType: string; model: string; mode: string; input_micros_per_mtok: number; output_micros_per_mtok: number; cache_read_micros_per_mtok?: number | null; cache_write_micros_per_mtok?: number | null; source?: string }
export interface OwnPrices { priceListId: string; currency: string; entries: Price[] }
export interface Prices { currency: string | null; catalogCurrency: string; activeList?: OwnPrices | null; entries: Price[] }
export interface Summary { items: { model?: string; requests?: number; promptTokens?: number; completionTokens?: number; costMicros?: Record<string, string> }[] }

export const readBudget = (workspaceId: string) => requestConsoleSessionJson<Budget | null>(`${usageUrl(workspaceId)}/budget`, {})
export const saveBudget = (workspaceId: string, budget: Budget) =>
  requestConsoleSessionJson<Budget>(`${usageUrl(workspaceId)}/budget`, { method: 'PUT', body: body({ ...budget, period: 'month' }) })
export const removeBudget = (workspaceId: string) => requestConsoleSessionJson(`${usageUrl(workspaceId)}/budget`, { method: 'DELETE' })
export const readPrices = (workspaceId: string) => requestConsoleSessionJson<Prices>(`${usageUrl(workspaceId)}/prices`, {})
export const savePrices = (workspaceId: string, currency: string, entries: Price[]) =>
  requestConsoleSessionJson<OwnPrices>(`${usageUrl(workspaceId)}/prices`, { method: 'PUT', body: body({ currency, entries }) })
export const readSummary = (workspaceId: string, from: Date, to: Date) =>
  requestConsoleSessionJson<Summary>(`${usageUrl(workspaceId)}/summary?${new URLSearchParams({ groupBy: 'model', from: from.toISOString(), to: to.toISOString() })}`, {})

// Bound each cancellable walk without retaining individual calls in the browser.
export async function readUnpricedModels(workspaceId: string, from: Date, to: Date, signal: AbortSignal): Promise<{ models: Set<string>; incomplete: boolean }> {
  const models = new Set<string>()
  const seen = new Set<string>()
  let cursor: string | null = null
  let pages = 0
  do {
    signal.throwIfAborted()
    const query = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), limit: '500' })
    if (cursor) query.set('cursor', cursor)
    const page = await requestConsoleSessionJson<{ items: { model: string; status: string; costMicros: string | null }[]; nextCursor: string | null }>(`${usageUrl(workspaceId)}/ledger?${query}`, { signal })
    signal.throwIfAborted()
    pages += 1
    for (const row of page.items) if (row.status !== 'budget_refused' && row.costMicros === null) models.add(row.model)
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new Error('Repeated ledger cursor')
    if (cursor) seen.add(cursor)
  } while (cursor && pages < 20)
  return { models, incomplete: Boolean(cursor) }
}

// The API does not report which flows use a connection, so the draft and the published version of
// every flow are read. A step that names no connection uses the default one.
export async function flowsUsing(workspaceId: string, connection: Connection): Promise<string[]> {
  const base = `/v1/flows/workspaces/${encodeURIComponent(workspaceId)}/flows`
  const uses = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false
    const node = value as { taskType?: unknown; input?: { connectionId?: unknown } }
    if (typeof node.taskType === 'string' && node.taskType.startsWith('llm.')) {
      const named = node.input?.connectionId
      if (named === connection.connectionId || (!named && connection.isDefault)) return true
    }
    return Object.values(value).some(uses)
  }
  const { items } = await requestConsoleSessionJson<{ items: { flowId: string; name?: string; publishedVersion?: number | null }[] }>(base, {})
  const names: string[] = []
  // A few at a time: a workspace may hold many flows.
  for (let start = 0; start < items.length; start += 4) {
    const found = await Promise.all(items.slice(start, start + 4).map(async (flow) => {
      const path = `${base}/${encodeURIComponent(flow.flowId)}`
      const reads = [requestConsoleSessionJson<{ definition?: unknown }>(path, {})]
      if (flow.publishedVersion != null) reads.push(requestConsoleSessionJson<{ definition?: unknown }>(`${path}/versions/${flow.publishedVersion}`, {}))
      const records = await Promise.all(reads)
      return records.some((record) => uses(record?.definition)) ? flow.name || flow.flowId : null
    }))
    names.push(...found.filter((name): name is string => name !== null))
  }
  return names
}
