import { test as base, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { startServer } from '../../csp/server.mjs';
import { sessionFor } from '../fixtures/shell.ts';
import { docs } from './console-docs-page.manifest.ts';
import { operation, successResult } from './operationDetail.manifest.ts';
import { consumption } from './console-workspace-dashboard-page.manifest.ts';

const test = base.extend({
  server: [async ({}, use) => {
    const server = await startServer();
    try { await use(server); } finally { await server.close(); }
  }, { scope: 'worker' }],
});
const personas = ['superadmin', 'tenant_admin', 'workspace_developer', 'workspace_viewer', 'tenant_developer'];
for (const locale of ['en', 'es']) for (const theme of ['light', 'dark']) {
  test.describe(`Server console rights ${locale} ${theme}`, () => {
    test.use({ viewport: { width: 375, height: 812 }, locale, colorScheme: theme });
    for (const role of personas) test(`${role} menu and page requests`, async ({ page, server }, info) => {
      const administrator = ['superadmin', 'tenant_admin'].includes(role);
      const member = role !== 'tenant_developer';
      const rights = { quota: administrator, inventory: true, operations: true, users: administrator };
      const tenant = { tenantId: 'synthetic-tenant', slug: 'synthetic-tenant', displayName: 'Synthetic Tenant', consoleRights: rights,
        identityContext: { consoleUserRealm: 'synthetic-realm' } };
      const session = sessionFor(role);
      session.principal.tenantIds = ['synthetic-tenant'];
      session.principal.workspaceIds = member ? ['synthetic-workspace'] : [];
      await page.clock.setFixedTime(new Date('2026-06-01T12:00:00Z'));
      await page.addInitScript(({ session, locale, theme }) => {
        sessionStorage.setItem('in-falcone.console-shell-session', JSON.stringify(session));
        localStorage.setItem('falcone-next-locale', locale);
        localStorage.setItem('falcone-next-theme', theme);
        sessionStorage.setItem('in-falcone.console-active-context', JSON.stringify({
          userId: session.principal.userId, tenantId: 'synthetic-tenant', workspaceId: 'other', updatedAt: '2026-06-01'
        }));
      }, { session, locale, theme });
      const calls = [], unexpected = [];
      await page.route('**/v1/**', async (route) => {
        const url = new URL(route.request().url());
        calls.push(url.pathname + url.search);
        const path = url.pathname;
        let body;
        if (path === '/v1/tenants') body = { items: [tenant], page: { after: null } };
        else if (path === '/v1/tenants/synthetic-tenant') body = tenant;
        else if (path === '/v1/workspaces') {
          const second = url.searchParams.has('page[after]');
          body = { items: [{ workspaceId: second ? 'synthetic-workspace' : 'other', tenantId: 'synthetic-tenant',
            displayName: second ? 'Beta' : 'Other', slug: second ? 'beta' : 'other', canOpen: second ? member : administrator }], page: { after: second ? null : '1' } };
        } else if (path === '/v1/tenants/synthetic-tenant/inventory') body = { tenantId: 'synthetic-tenant', workspaceCount: 1, applicationCount: 0, managedResourceCount: 0, serviceAccountCount: 0 };
        else if (path.startsWith('/v1/metrics/tenants/synthetic-tenant/') && administrator) body = { dimensions: [] };
        else if (path === '/v1/async-operation-query') {
          const query = route.request().postDataJSON();
          body = query.queryType === 'detail' ? operation : query.queryType === 'result' ? successResult
            : query.queryType === 'logs' ? { queryType: 'logs', entries: [], total: 0, pagination: { offset: 0, limit: 20 } }
            : { queryType: 'list', items: [], total: 0, pagination: { offset: 0, limit: 20 } };
        }
        else if (path === '/v1/iam/realms/synthetic-realm/users' && administrator) body = { items: [], page: { after: null } };
        else if (path === '/v1/workspaces/synthetic-workspace/docs' && member) body = { ...docs, workspaceId: 'synthetic-workspace' };
        else if (path === '/v1/workspaces/synthetic-workspace/consumption' && member) body = consumption;
        else if (!member && ['/v1/workspaces/synthetic-workspace/docs', '/v1/workspaces/synthetic-workspace/consumption'].includes(path)) return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
        else { unexpected.push(path); return route.fulfill({ status: 500, json: { code: 'UNEXPECTED_REQUEST' } }); }
        await route.fulfill({ json: body });
      });
      const open = async (path) => {
        calls.length = 0;
        await page.goto(server.url(path));
        await expect(page.locator('main h1')).toBeVisible();
        await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0);
      };
      await open('console/overview');
      await expect(page.getByTestId('console-tenant-inventory-summary')).toBeVisible();
      await expect(page.getByTestId('console-tenant-quota-summary')).toHaveCount(administrator ? 1 : 0);
      expect(calls.filter((path) => path.startsWith('/v1/metrics/'))).toEqual(administrator ? ['/v1/metrics/tenants/synthetic-tenant/quotas'] : []);
      await page.getByRole('button', { name: locale === 'en' ? 'Open navigation' : 'Abrir navegación', exact: true }).click();
      const drawer = page.getByRole('dialog');
      if (member) {
        const picker = drawer.getByRole('button', { name: locale === 'en' ? 'Active workspace' : 'Área de trabajo activa' });
        await picker.click();
        await expect(page.getByRole('menuitemradio', { name: 'Beta', exact: true })).toBeVisible();
        await expect(page.getByRole('menuitemradio', { name: 'Other', exact: true })).toHaveCount(administrator ? 1 : 0);
        await page.keyboard.press('Escape');
      } else {
        await drawer.getByRole('button', { name: locale === 'en' ? 'Active workspace' : 'Área de trabajo activa' }).click();
        await expect(page.getByText(locale === 'en' ? 'You have no accessible workspaces.' : 'No tienes áreas de trabajo a las que puedas acceder.')).toBeVisible();
        await page.keyboard.press('Escape');
      }
      if (!administrator) expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('in-falcone.console-active-context')).workspaceId)).toBe(member ? 'synthetic-workspace' : null);
      await info.attach(`menu-${role}-${locale}-${theme}`, { body: await page.screenshot(), contentType: 'image/png' });
      const accessibility = await new AxeBuilder({ page }).analyze();
      expect(accessibility.violations.filter((item) => ['serious', 'critical'].includes(item.impact))).toEqual([]);
      await open('console/workspaces');
      expect(calls.filter((path) => path.startsWith('/v1/metrics/')).sort()).toEqual(administrator ? [
        '/v1/metrics/tenants/synthetic-tenant/overview', '/v1/metrics/tenants/synthetic-tenant/quotas'
      ] : []);
      await open('console/operations');
      await expect(page.locator('main [aria-busy="true"]')).toHaveCount(0);
      expect(calls.filter((path) => path === '/v1/async-operation-query')).toHaveLength(1);
      expect(calls.filter((path) => path.startsWith('/v1/iam/'))).toHaveLength(administrator ? 1 : 0);
      await open('console/operations/op_1');
      await expect(page.locator('.operation-detail')).toBeVisible();
      await expect.poll(() => calls.filter((path) => path === '/v1/async-operation-query').length).toBe(3);
      expect(calls.filter((path) => path.startsWith('/v1/iam/'))).toHaveLength(administrator ? 1 : 0);
      for (const [path, endpoint] of [
        ['console/workspaces/synthetic-workspace/docs', '/v1/workspaces/synthetic-workspace/docs'],
        ['console/workspaces/synthetic-workspace', '/v1/workspaces/synthetic-workspace/consumption'],
      ]) {
        await open(path);
        await expect.poll(() => calls.filter((path) => path === endpoint).length).toBe(1);
        await expect(page.getByRole('button', { name: locale === 'en' ? 'Retry' : 'Reintentar', exact: true })).toHaveCount(0);
      }
      await open('console/flows/f1/runs?startedAfter=2026-02-02T00%3A00%3A00Z&startedBefore=2026-02-01T00%3A00%3A00Z');
      if (member) await expect(page.locator('main input[aria-invalid="true"]')).toHaveCount(2);
      expect(calls.filter((path) => path.startsWith('/v1/flows/'))).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(unexpected).toEqual([]);
    });
  });
}
