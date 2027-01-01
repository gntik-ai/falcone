import { expect, test, vi } from 'vitest'
import model from '../../../packages/internal-contracts/src/authorization-model.json'
import { METRICS_HANDLERS } from '../../control-plane/metrics-handlers.mjs'

vi.mock('../../control-plane/dimension-quota.mjs', () => ({ ENFORCED_DIMENSION_KEYS: new Set() }))

test('quota and overview grants match the tenant and workspace metrics guard', async () => {
  for (const [matrix, scopes] of [[model.permission_matrix.tenant, ['tenant', 'workspace']], [model.permission_matrix.workspace, ['workspace']]] as const) for (const entry of matrix) {
    for (const scope of scopes) for (const kind of ['quota', 'overview']) {
      const workspace = scope === 'workspace'
      const handler = `metrics${workspace ? 'Workspace' : 'Tenant'}${kind === 'quota' ? 'Quotas' : 'Overview'}`
      const result = await METRICS_HANDLERS[handler]({
        params: workspace ? { workspaceId: 'workspace' } : { tenantId: 'tenant' },
        identity: { actorType: entry.role, roles: [entry.role], tenantId: 'tenant', workspaceIds: ['workspace'] },
        callerContext: {},
        pool: {
          query: async () => ({ rows: [{ id: 'workspace', tenant_id: 'tenant' }] }),
          connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
        },
      })
      expect(result.statusCode === 200, `${entry.role}: ${scope}.${kind}.read`).toBe((entry.allowed_actions as string[]).includes(`${scope}.${kind}.read`))
    }
  }
})
