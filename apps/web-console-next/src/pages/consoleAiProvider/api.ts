// Default AI provider of a workspace. Only the NAME of a workspace secret travels here: no method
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
