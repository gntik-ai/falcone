import { monthBounds } from '../src/pages/consoleAiProvider/amounts'

// What the page reads besides the default provider, for a workspace with no limit and no spending.
export function usageRoutes(workspaceId: string) {
  const usage = `/v1/workspaces/${workspaceId}/llm-usage`
  const { from, to } = monthBounds()
  return {
    [`GET /v1/workspaces/${workspaceId}/llm-providers`]: { items: [] },
    [`GET ${usage}/ledger?${new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), limit: '500' })}`]: { items: [], nextCursor: null },
    [`GET ${usage}/budget`]: () => Response.json(null),
    [`GET ${usage}/prices`]: { currency: null, catalogCurrency: 'USD', entries: [] },
    [`GET ${usage}/summary?${new URLSearchParams({ groupBy: 'model', from: from.toISOString(), to: to.toISOString() })}`]: { items: [] },
  }
}
