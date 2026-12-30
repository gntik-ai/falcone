import { render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import i18n, { changeLocale } from '../src/i18n'
import en from '../src/locales/en/pages.console-flow-designer-page.json'
import es from '../src/locales/es/pages.console-flow-designer-page.json'
import { TaskPropertyPanel } from '../src/pages/consoleFlowDesigner/panels/TaskPropertyPanel'
import { MapPanel } from '../src/pages/consoleFlowDesigner/panels/MapPanel'
import { FlowSettings } from '../src/pages/consoleFlowDesigner/panels/FlowSettings'
import type { TaskNode } from '../src/pages/consoleFlowDesigner/flows'
import { chooseOption, login } from './shell-support'

// Issue #2417: the AI step chooses a connection; empty means the workspace default.
const descriptor = { id: 'llm.complete', label: 'LLM Complete', category: 'ai', inputSchema: { type: 'object', properties: { model: { type: 'string' }, connectionId: { type: 'string' } } } }
let inputs: unknown[]

// The panel is rendered without its page, which is what registers these bundles in the application.
i18n.addResourceBundle('en', 'pages.console-flow-designer-page', en, true, true)
i18n.addResourceBundle('es', 'pages.console-flow-designer-page', es, true, true)

function Step({ initial }: { initial: Record<string, unknown> }) {
  const [node, setNode] = useState<TaskNode>({ id: 'ask', type: 'task', taskType: 'llm.complete', input: initial })
  return <TaskPropertyPanel workspaceId="ws-1" node={node} descriptor={descriptor} onChange={(next) => { inputs.push(next.input); setNode(next) }} />
}
beforeEach(() => {
  inputs = []
  // Without a session the request is refused before it is sent.
  login(['tenant_admin'], ['synthetic-tenant'], ['ws-1'])
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/v1/workspaces/ws-1/llm-providers'
    ? Response.json({ items: [{ connectionId: 'default', isDefault: true }, { connectionId: 'second', displayName: 'Second' }] })
    : Response.json({ code: 'NOT_FOUND' }, { status: 404 })))
})

describe.each([['en', en], ['es', es]] as const)('in %s', (locale, copy) => {
  beforeEach(async () => { await changeLocale(locale) })

  test('offers the connections and empty removes the value', async () => {
    render(<Step initial={{ model: 'm' }} />)
    const select = screen.getByRole('combobox', { name: copy.connection })
    expect(select).toHaveTextContent(copy.defaultConnection)
    expect(screen.getByText(copy.connectionHelp)).toBeVisible()
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await chooseOption(select, 'Second')
    expect(inputs.at(-1)).toEqual({ model: 'm', connectionId: 'second' })
    await chooseOption(select, copy.defaultConnection)
    expect(inputs.at(-1)).toEqual({ model: 'm' })
  })

  test.each(['loop', 'failure'] as const)('offers workspace connections in the %s task', async (kind) => {
    const task: TaskNode = { id: 'ask', type: 'task', taskType: 'llm.complete', input: {} }
    if (kind === 'loop') {
      render(<MapPanel workspaceId="ws-1" node={{ id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' }, body: task }} taskTypes={[descriptor]} onChange={() => {}} />)
    } else {
      render(<FlowSettings workspaceId="ws-1" definition={{ apiVersion: 'v1.1', name: 'Flow', nodes: [], onFailure: task }} taskTypes={[descriptor]} onChange={() => {}} />)
    }
    const select = screen.getByRole('combobox', { name: copy.connection })
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await chooseOption(select, 'Second')
    expect(fetch).toHaveBeenCalledWith('/v1/workspaces/ws-1/llm-providers', expect.anything())
  })

  test('keeps a stored connection that no longer exists, marked', async () => {
    render(<Step initial={{ model: 'm', connectionId: 'gone' }} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: copy.connection })).toHaveTextContent(copy.connectionMissing.replace('{id}', 'gone')))
    expect(inputs).toEqual([])
  })

  test('says when the connections cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'FORBIDDEN' }, { status: 403 })))
    render(<Step initial={{ connectionId: 'second' }} />)
    expect(await screen.findByText(copy.connectionsFailed)).toBeVisible()
    expect(screen.getByRole('combobox', { name: copy.connection })).toHaveTextContent('second')
  })
})
