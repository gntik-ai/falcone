// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { sessionCases } from './cases/session.mjs'
import * as session from '../src/session'
import { loginSession, recordFetch, sessionKey, snapshot, withSession } from './cases/support.mjs'

for (const [name, run] of sessionCases) it(name, run)

it('retry 401 keeps the refreshed session and emits no event after one refresh', () => withSession(async () => {
  const events = vi.fn()
  const unsubscribe = session.subscribeConsoleSessionInvalidated(events)
  try {
    session.persistConsoleShellSession(loginSession())
    const requests = recordFetch((_request, index) => index === 2
      ? Response.json(loginSession({ tokenSet: { ...snapshot.tokenSet, accessToken: 'synthetic-new-access' } }))
      : Response.json({ code: 'RETRY_401' }, { status: 401 }))
    await expect(session.requestConsoleSessionJson('/v1/tenants')).rejects.toMatchObject({ status: 401, code: 'RETRY_401' })
    expect(session.readConsoleShellSession()?.tokenSet?.accessToken).toBe('synthetic-new-access')
    expect(session.readConsoleAuthStatusHint()).toBeNull()
    expect(events).not.toHaveBeenCalled()
    expect(requests.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET'])
  } finally {
    unsubscribe()
  }
}))

it('two concurrent retry 401s preserve the session', () => withSession(async () => {
  session.persistConsoleShellSession(loginSession())
  const events = vi.fn()
  const unsubscribe = session.subscribeConsoleSessionInvalidated(events)
  const remove = vi.spyOn(Storage.prototype, 'removeItem')
  let release!: () => void
  const bothRetries = new Promise<void>((resolve) => { release = resolve })
  let retries = 0
  try {
    const requests = recordFetch(async ({ method, headers }) => {
      if (method === 'POST') return Response.json(loginSession({ tokenSet: { ...snapshot.tokenSet, accessToken: 'synthetic-new-access' } }))
      if (headers.get('Authorization') === 'Bearer synthetic-new-access') {
        if (++retries === 2) release()
        await bothRetries
      }
      return Response.json({ code: 'DENIED' }, { status: 401 })
    })
    const results = await Promise.allSettled([
      session.requestConsoleSessionJson('/v1/tenants'), session.requestConsoleSessionJson('/v1/workspaces'),
    ])
    expect(results).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ status: 401 }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ status: 401 }) }),
    ])
    expect(requests.filter(({ method }) => method === 'GET')).toHaveLength(4)
    expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(1)
    expect(events).not.toHaveBeenCalled()
    expect(remove.mock.calls.filter(([key]) => key === sessionKey)).toHaveLength(0)
    expect(session.readConsoleShellSession()).not.toBeNull()
  } finally {
    remove.mockRestore()
    unsubscribe()
  }
}))

it.each([403, 500, 'network'])('retry %s preserves the session', (retryStatus) => withSession(async () => {
  session.persistConsoleShellSession(loginSession())
  const requests = recordFetch((_request, index) => {
    if (index === 1) return Response.json({}, { status: 401 })
    if (index === 2) return Response.json(loginSession())
    if (retryStatus === 'network') throw new TypeError('Synthetic network failure')
    return Response.json({}, { status: retryStatus })
  })
  await expect(session.requestConsoleSessionJson('/v1/tenants')).rejects.toMatchObject(
    retryStatus === 'network' ? { message: 'Synthetic network failure' } : { status: retryStatus },
  )
  expect(session.readConsoleShellSession()).not.toBeNull()
  expect(requests).toHaveLength(3)
}))

it('no-access-token 401 does not fetch', () => withSession(async () => {
  const requests = recordFetch(() => { throw new Error('Must not fetch') })
  await expect(session.requestConsoleSessionJson('/v1/tenants')).rejects.toMatchObject({ status: 401, code: 'HTTP_401' })
  expect(requests).toHaveLength(0)
}))
