import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '../parity/harness.mjs';
import { endpoints, tenant, users, usersPath, workspace } from '../parity/pages/console-members-page.manifest.ts';

const copies = Object.fromEntries(['es', 'en'].map((locale) => [locale, JSON.parse(readFileSync(new URL(`../../src/locales/${locale}/pages.console-members-page.json`, import.meta.url), 'utf8'))]));
const bob = users[1];
const userPath = `${usersPath}/${bob.userId}`;
const preview = {
  userId: bob.userId, deleted: false, username: bob.username, refusal: null, tenantName: tenant.displayName, roles: ['tenant_developer'], workspace: null,
  lastAdministratorOfWorkspace: { workspaceId: workspace.workspaceId, name: workspace.displayName }, tokenValiditySeconds: 360,
  serviceAccounts: [{ serviceAccountId: 'synthetic-sa', name: 'synthetic-nightly-export', workspaceId: workspace.workspaceId, workspaceName: workspace.displayName }],
};
// The harness accepts only the page's own text and these synthetic answers. The page's removal warning
// reads the same path as the preview, so the preview below replaces it.
const { membersRemovalWarning: _, ...pageEndpoints } = endpoints;
const deleteEndpoints = {
  ...pageEndpoints,
  membersDeletionPreview: { method: 'GET', path: userPath, fixtures: { success: { body: preview } } },
  membersDeleteUser: { method: 'DELETE', path: userPath, fixtures: { success: { body: { userId: bob.userId, deleted: true } } } },
};

// Keyboard only: Tab until the control has the focus.
async function tabTo(page, locator) {
  for (let presses = 0; presses < 80; presses += 1) {
    if (await locator.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(locator).toBeFocused();
}

for (const locale of ['es', 'en']) for (const [width, theme] of [[375, 'light'], [1280, 'dark']]) {
  test.describe(`delete a user | ${locale} | ${width} | ${theme}`, () => {
    test.use({ role: 'tenant_owner', locale, viewport: { width, height: 800 }, pageEndpoints: deleteEndpoints });

    test('cancel returns the focus; the typed name deletes once and the notice takes the focus', async ({ parity }, info) => {
      const page = parity.page, copy = copies[locale];
      const fill = (text, values) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
      await page.addInitScript((value) => localStorage.setItem('falcone-next-theme', value), theme);
      await page.route(/\/v1\/tenants(?:\/synthetic-tenant)?(?:\?.*)?$/, async (route) => {
        const url = new URL(route.request().url());
        await route.fulfill({ json: url.pathname === '/v1/tenants' ? { items: [tenant], page: { after: null } } : { tenant } });
      });
      await page.route(/\/v1\/workspaces\?.*$/, (route) => route.fulfill({ json: { items: [workspace], page: { after: null } } }));
      await parity.open('/console/members');

      const trigger = page.getByRole('button', { name: fill(copy.deletion.actionNamed, { user: bob.username }), exact: true });
      await trigger.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('alertdialog');
      await expect(dialog.getByText(copy.deletion.continues)).toBeVisible();
      await expect(dialog.getByText(fill(copy.deletion.sessions, { minutes: '6' }))).toBeVisible();
      await expect(dialog.getByText(fill(copy.deletion.lastWorkspaceAdmin, { workspace: workspace.displayName }))).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await page.keyboard.press('Enter');
      const input = dialog.getByRole('textbox');
      const confirm = dialog.getByRole('button', { name: copy.deletion.confirm, exact: true });
      await expect(input).toBeVisible();
      await tabTo(page, input);
      await page.keyboard.type('Bob');
      await page.keyboard.press('Enter');
      await expect(confirm).toBeDisabled();
      expect(parity.network.requests.filter(({ method }) => method === 'DELETE')).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-testid="delete-user-dialog"]').analyze()).violations).toEqual([]);
      const box = await dialog.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await info.attach(`delete-dialog-${locale}-${width}-${theme}`, { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });

      for (let index = 0; index < 'Bob'.length; index += 1) await page.keyboard.press('Backspace');
      await page.keyboard.type(bob.username);
      await page.keyboard.press('Enter');
      const done = page.getByRole('heading', { name: fill(copy.deletion.done, { user: bob.username }) });
      await expect(done).toBeFocused();
      await expect(page.getByText('synthetic-nightly-export', { exact: false })).toBeVisible();
      expect(parity.network.requests.filter(({ method }) => method === 'DELETE')).toHaveLength(1);
      await info.attach(`deleted-notice-${locale}-${width}-${theme}`, { body: await page.screenshot({ fullPage: true, animations: 'disabled' }), contentType: 'image/png' });
    });
  });
}
