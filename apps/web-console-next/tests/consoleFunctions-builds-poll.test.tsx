import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

const api = vi.hoisted(() => ({ listBuilds: vi.fn(), getAction: vi.fn(), listVersions: vi.fn() }))
vi.mock('../src/pages/consoleFunctions/api', async (original) => ({
  ...(await original<typeof import('../src/pages/consoleFunctions/api')>()),
  listBuilds: api.listBuilds, getAction: api.getAction, listVersions: api.listVersions,
}))
import { useFunctions } from '../src/pages/consoleFunctions/useFunctions'
import { action } from './parity/pages/console-functions-page.manifest'

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

test('a failed build poll keeps the last known build and polling recovers to the final result', async () => {
  const fn = { ...action(1, 'pyfn'), tenantId: 't1', workspaceId: 'w1', execution: { runtime: 'python:3.12' } }
  api.getAction.mockResolvedValue(fn)
  api.listVersions.mockResolvedValue({ items: [] })
  api.listBuilds
    .mockResolvedValueOnce({ items: [{ buildId: 'b1', status: 'building' }] })
    .mockRejectedValueOnce({ status: 503, message: 'down' })
    .mockResolvedValue({ items: [{ buildId: 'b1', status: 'succeeded', revisionId: 'r1' }] })
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const { result } = renderHook(() => useFunctions({ tenantId: 't1', workspaceId: 'w1', notify: vi.fn() }))
  act(() => { result.current.select(fn.resourceId) })
  await waitFor(() => expect(result.current.builds.data?.items[0]?.status).toBe('building'))
  await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
  await waitFor(() => expect(result.current.builds.phase).toBe('error'))
  // the last known build survives the failed poll
  expect(result.current.builds.data?.items[0]?.status).toBe('building')
  await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
  await waitFor(() => expect(result.current.builds.data?.items[0]?.status).toBe('succeeded'))
  expect(api.listBuilds).toHaveBeenCalledTimes(3)
})
