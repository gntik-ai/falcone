import assert from 'node:assert/strict'

export const httpCases = [
  ['continuation refusal preserves unknown outcome step ids', async () => {
    const { requestJson } = await import('@in-falcone/console-api/http')
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => Response.json({ code: 'RUN_OUTCOME_UNKNOWN', stepIds: ['pay', 'email'] }, { status: 409 })
      await assert.rejects(requestJson('/v1/example'), error => {
        assert.equal(error.code, 'RUN_OUTCOME_UNKNOWN')
        assert.deepEqual(error.stepIds, ['pay', 'email'])
        return true
      })
    } finally { globalThis.fetch = originalFetch }
  }],
  ['native execution refusal preserves its structured reason', async () => {
    const { requestJson } = await import('@in-falcone/console-api/http')
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => Response.json({ code: 'NATIVE_DEFINITION_REJECTED', reason: 'Unsupported node: parallel-control' }, { status: 422 })
      await assert.rejects(requestJson('/v1/example'), error => {
        assert.equal(error.status, 422)
        assert.equal(error.code, 'NATIVE_DEFINITION_REJECTED')
        assert.equal(error.reason, 'Unsupported node: parallel-control')
        return true
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  }],
  ['default GET preserves the JSON and API headers without an idempotency key', async () => {
    const { requestJson } = await import('@in-falcone/console-api/http')
    const originalFetch = globalThis.fetch
    try {
      let observed
      globalThis.fetch = async (url, options) => {
        observed = { url, options }
        return Response.json({ ok: true })
      }
      assert.deepEqual(await requestJson('/v1/example'), { ok: true })
      assert.equal(observed.url, '/v1/example')
      assert.equal(observed.options.method, 'GET')
      const headers = observed.options.headers
      assert.equal(headers.get('Accept'), 'application/json')
      assert.equal(headers.get('Content-Type'), 'application/json')
      assert.equal(headers.get('X-API-Version'), '2026-03-26')
      assert.match(headers.get('X-Correlation-Id'), /^corr_.+/)
      assert.equal(headers.get('Idempotency-Key'), null)
    } finally {
      globalThis.fetch = originalFetch
    }
  }],
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(method => [
    `${method} with idempotency preserves the idem header`, async () => {
      const { requestJson } = await import('@in-falcone/console-api/http')
      const originalFetch = globalThis.fetch
      try {
        let headers
        globalThis.fetch = async (_url, options) => {
          headers = options.headers
          return Response.json({ ok: true })
        }
        await requestJson('/v1/example', { method, ...(method === 'GET' ? { idempotent: true } : {}) })
        assert.match(headers.get('Idempotency-Key'), /^idem_.+/)
      } finally {
        globalThis.fetch = originalFetch
      }
    }
  ])
]
