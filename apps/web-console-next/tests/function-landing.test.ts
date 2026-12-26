import { expect, test } from 'vitest'
import { canOpenNavigationPath, firstPermittedConsolePath } from '../src/shell/navigation'

test.each(['superadmin', 'platform_admin', 'platform_operator', 'platform_auditor', 'tenant_owner', 'tenant_admin',
  'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_admin', 'workspace_developer', 'workspace_viewer', 'unknown'])('lands %s on its first permitted page', (role) => {
  const path = firstPermittedConsolePath([role])
  expect(path).toBe('/console/overview')
  expect(canOpenNavigationPath(path, [role])).toBe(true)
})
test('a developer cannot restore an inaccessible Observability or platform intent', () => {
  expect(canOpenNavigationPath('/console/observability?x=1', ['tenant_developer'])).toBe(false)
  expect(canOpenNavigationPath('/console/runtime', ['tenant_developer'])).toBe(false)
  expect(canOpenNavigationPath('/console/iam-access', ['tenant_developer'])).toBe(false)
  expect(canOpenNavigationPath('/console/settings?x=1#h', ['tenant_developer'])).toBe(true)
})
