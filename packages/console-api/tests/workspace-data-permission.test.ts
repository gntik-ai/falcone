import { describe, expect, it } from 'vitest'
import model from '../../internal-contracts/src/authorization-model.json'
import { getConsolePermissions } from '../src/permissions'

const scope = { identity: { tenantId: 't', workspaceIds: ['w'] }, workspace: { id: 'w', tenant_id: 't' } }
const actions = ['bucket.read', 'bucket.write', 'topic.publish'] as const

describe('workspace data actions follow the authorization model (#2397)', () => {
  for (const entry of model.permission_matrix.workspace) {
    for (const action of actions) {
      const allowed = (entry.allowed_actions as string[]).includes(action)
      if (!allowed && !(entry.denied_actions as string[]).includes(action)) continue
      it(`${entry.role} ${allowed ? 'may' : 'may not'} ${action}`, () => {
        expect(getConsolePermissions(['tenant_developer', entry.role], scope).can(action)).toBe(allowed)
      })
    }
  }

  it('treats platform_admin as the API does, which counts it as a superadmin', () => {
    for (const action of actions) expect(getConsolePermissions(['platform_admin'], scope).can(action)).toBe(true)
  })

  it('grants nothing outside the bound workspace', () => {
    const elsewhere = { ...scope, workspace: { id: 'other', tenant_id: 't' } }
    for (const action of actions) expect(getConsolePermissions(['workspace_developer'], elsewhere).can(action)).toBe(false)
  })

  it('names a workspace developer instead of the read-only organization role', () => {
    const permissions = getConsolePermissions(['tenant_developer', 'workspace_developer'], scope)
    expect(permissions.highestRoleLabel).toBe('Developer de área de trabajo')
    expect(permissions.isReadOnly).toBe(false)
  })
})
