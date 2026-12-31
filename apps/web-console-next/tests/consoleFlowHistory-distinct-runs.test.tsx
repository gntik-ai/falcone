import { render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import ConsoleFlowHistoryPage from '../src/pages/consoleFlowHistory'
import { emptyFilters, executionsPath } from '../src/pages/consoleFlowHistory/api'
import { login, strictFetch } from './shell-support'

vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({ activeWorkspaceId: 'synthetic-workspace' }),
}))
vi.mock('../src/shell/permissions', () => ({
  usePermissions: () => ({ can: () => true }),
}))

test('history displays distinct run labels for two executions of the same organization and flow', async () => {
  login()
  const organizationId = '12345678-1234-1234-1234-123456789abc'
  const executionIds = [
    `${organizationId}:f1:11111111-1111-4111-8111-111111111111`,
    `${organizationId}:f1:22222222-2222-4222-8222-222222222222`,
  ]
  const requests = strictFetch({
    'GET /v1/flows/workspaces/synthetic-workspace/flows/f1': {
      flowId: 'f1', name: 'Order processing', nativeFlow: false,
    },
    [`GET ${executionsPath('synthetic-workspace', 'f1', emptyFilters)}`]: {
      items: executionIds.map((executionId) => ({
        executionId, workflowId: 'f1', status: 'Completed', triggerType: 'manual',
        startedAt: '2026-12-29T12:00:00Z',
      })),
    },
  })

  render(<MemoryRouter initialEntries={['/console/flows/f1/runs']}><Routes>
    <Route path="/console/flows/:flowId/runs" element={<ConsoleFlowHistoryPage />} />
  </Routes></MemoryRouter>)

  await screen.findByTitle(executionIds[0])
  await screen.findByTitle(executionIds[1])
  requests.verify()
  const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1)
  expect(rows).toHaveLength(2)
  const labels = rows.map((row) => within(row).getAllByRole('cell')[0].textContent)
  expect(labels[0]).toBeTruthy()
  expect(labels[1]).toBeTruthy()
  expect(labels[0], 'Run labels must distinguish executions with the same organization prefix').not.toBe(labels[1])
})
