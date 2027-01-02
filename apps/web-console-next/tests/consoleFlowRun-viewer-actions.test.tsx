import { render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { getConsolePermissions } from '@in-falcone/console-api/permissions'
import { Actions } from '../src/pages/consoleFlowRun/Actions'
import { PermissionsProvider } from '../src/shell/permissions'

vi.mock('../src/shell/session', () => ({
  useSession: () => ({ principal: {
    platformRoles: ['tenant_viewer', 'workspace_viewer'],
    tenantIds: ['t1'], workspaceIds: ['w1'],
  } }),
}))
vi.mock('../src/shell/context', () => ({
  useConsoleContext: () => ({ activeTenantId: 't1', activeWorkspaceId: 'w1' }),
}))
vi.mock('../src/pages/consoleFlowRun/notify', () => ({
  useNotify: () => vi.fn(), useActionError: () => vi.fn(),
}))

afterEach(() => vi.unstubAllGlobals())

test('a workspace viewer cannot cancel or retry a run but retains named-approver actions', () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('This component test must not make network requests') }))
  const permissions = getConsolePermissions(['tenant_viewer', 'workspace_viewer'])
  expect(permissions.can('flow.run')).toBe(false)
  expect(permissions.can('flow.approval.decide')).toBe(true)

  const toolbar = (status: string) => <PermissionsProvider><Actions
    workspaceId="w1" flowId="f1" executionId="e1" status={status}
    waitingApproval={{ nodeId: 'review', signalName: 'review-decision' }}
    onCancelled={vi.fn()} onSignalSent={vi.fn()} onRetried={vi.fn()}
  /></PermissionsProvider>
  const view = render(toolbar('Running'))
  expect(screen.getByTestId('run-approve-button')).toBeEnabled()
  expect(screen.getByTestId('run-reject-button')).toBeEnabled()
  expect.soft(screen.queryByTestId('run-cancel-button'), 'Viewers without flow.run must not be offered Cancel on a running run').not.toBeInTheDocument()

  view.rerender(toolbar('Failed'))
  expect(screen.queryByTestId('run-continue-button')).not.toBeInTheDocument()
  expect.soft(screen.queryByTestId('run-retry-button'), 'Viewers without flow.run must not be offered Retry on a failed run').not.toBeInTheDocument()
})
