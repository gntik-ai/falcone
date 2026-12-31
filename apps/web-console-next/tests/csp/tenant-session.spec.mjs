import { test, expect } from '@playwright/test';
import { buildConsoleLoginSessionFixture, buildConsoleSignupPolicyFixture } from '@in-falcone/console-api/fixtures';
import { flowsEndpoints } from '../parity/pages/console-flows-page.manifest.ts';
import { functionsEndpoints } from '../parity/pages/console-functions-page.manifest.ts';
import { endpoints as storageEndpoints } from '../parity/pages/console-storage-page.manifest.ts';
import { capabilitiesPath, capabilityFixtures } from '../parity/pages/console-realtime-page.manifest.ts';
import { overviewEndpoints } from '../parity/pages/overview.manifest.ts';
import { startServer } from './server.mjs';

// Only synthetic credentials are entered; do not retain credential-entry traces.
test.use({ trace: 'off', locale: 'en-US' });
let server;
test.beforeAll(async () => { server = await startServer(); });
test.afterAll(async () => { await server?.close(); });
const sessionKey = 'in-falcone.console-shell-session';
const contextKey = 'in-falcone.console-active-context';
const tenantId = 'synthetic-tenant';
const workspaces = ['synthetic-workspace', 'second-workspace'];
function session(userId = 'synthetic-user') {
  const value = buildConsoleLoginSessionFixture();
  Object.assign(value.principal, { userId, platformRoles: ['tenant_developer'], tenantIds: [tenantId], workspaceIds: workspaces });
  return value;
}
async function install(page, userId) {
  const contextCalls = [];
  const unmatched = [];
  const endpoints = Object.values({ ...flowsEndpoints, ...functionsEndpoints, ...storageEndpoints, ...overviewEndpoints });
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/v1/auth/signups/policy') return route.fulfill({ json: buildConsoleSignupPolicyFixture() });
    if (pathname === '/v1/auth/login-sessions') return route.fulfill({ status: 201, json: session(userId) });
    if (pathname === `/v1/tenants/${tenantId}`) {
      contextCalls.push(pathname);
      return route.fulfill({ json: { tenantId, displayName: 'Synthetic Organization' } });
    }
    if (pathname === '/v1/workspaces') {
      contextCalls.push(pathname);
      return route.fulfill({ json: { items: workspaces.map((workspaceId) => ({ workspaceId, tenantId, displayName: workspaceId })) } });
    }
    if (pathname === capabilitiesPath) return route.fulfill({ status: 200, json: capabilityFixtures.success.body });
    const endpoint = endpoints.find((candidate) => candidate.method === request.method() && candidate.path.split('?')[0] === pathname.replace('second-workspace', 'synthetic-workspace'));
    if (endpoint) {
      const fixture = endpoint.fixtures.success;
      return route.fulfill({ status: fixture.status ?? 200, json: fixture.body });
    }
    unmatched.push(`${request.method()} ${pathname}`);
    return route.fulfill({ status: 403, json: { code: 'FORBIDDEN' } });
  });
  return { contextCalls, unmatched };
}
async function signIn(page, userId = 'synthetic-user') {
  await page.goto(server.url('login'));
  await page.getByLabel('Organization (optional)', { exact: true }).fill('synthetic-org');
  await page.getByLabel('Username', { exact: true }).fill(userId);
  await page.getByLabel('Password', { exact: true }).fill('synthetic-password');
  await page.getByRole('button', { name: 'Sign in to the console', exact: true }).click();
  await expect(page).toHaveURL(/\/console\/overview$/);
  await expect(page.getByRole('heading', { name: 'Console overview', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Active organization', exact: true })).toContainText('Synthetic Organization');
  await page.goto(server.url('console/settings'));
}
async function selectWorkspace(page, workspaceId) {
  await page.getByRole('button', { name: /Active workspace$/ }).click();
  await page.getByRole('menuitemradio', { name: workspaceId, exact: true }).click();
  await expect.poll(() => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key))?.workspaceId, contextKey)).toBe(workspaceId);
}

test('tenant developer signs in from login, opens workspace pages and retains organization after expiration', async ({ page }) => {
  const { contextCalls, unmatched } = await install(page);
  const login = page.waitForRequest((request) => new URL(request.url()).pathname === '/v1/auth/login-sessions');
  await signIn(page);
  expect((await login).postDataJSON().tenantId).toBe('synthetic-org');
  await expect(page.getByRole('combobox', { name: 'Active organization', exact: true })).toContainText('Synthetic Organization');
  await selectWorkspace(page, workspaces[0]);
  for (const [path, title] of [['flows', 'Flows'], ['functions', 'Functions: manage versions and calls'], ['storage', 'Storage / objects']]) {
    await page.goto(server.url(`console/${path}`));
    await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Active workspace$/ })).toContainText(workspaces[0]);
  }
  expect(contextCalls).toContain(`/v1/tenants/${tenantId}`);
  expect(unmatched).toEqual([]);
  await page.evaluate((key) => {
    const value = JSON.parse(sessionStorage.getItem(key));
    value.expiresAt = value.refreshExpiresAt = value.tokenSet.expiresAt = value.tokenSet.refreshExpiresAt = '2000-01-01T00:00:00Z';
    sessionStorage.setItem(key, JSON.stringify(value));
  }, sessionKey);
  await page.reload();
  await expect(page).toHaveURL(server.url('login'));
  await expect(page.getByLabel('Organization (optional)', { exact: true })).toHaveValue('synthetic-org');
});

for (const secondUser of ['synthetic-user', 'another-user']) test(`two tabs retain different workspaces across reload with ${secondUser}`, async ({ page, context }) => {
  await install(page); await signIn(page); await selectWorkspace(page, workspaces[0]);
  const second = await context.newPage();
  await install(second, secondUser); await signIn(second, secondUser); await selectWorkspace(second, workspaces[1]);
  await page.reload(); await second.reload();
  await expect(page.getByRole('button', { name: /Active workspace$/ })).toContainText(workspaces[0]);
  await expect(second.getByRole('button', { name: /Active workspace$/ })).toContainText(workspaces[1]);
  expect(await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)).principal.userId, sessionKey)).toBe('synthetic-user');
});


test('failed sign-in always suggests checking the organization without exposing account details', async ({ page }) => {
  await install(page);
  const messages = [];
  for (const [organization, username, reason] of [
    ['unknown', 'synthetic-user', 'Organization not found'],
    ['synthetic-org', 'unknown', 'Account not found'],
    ['synthetic-org', 'synthetic-user', 'Wrong password'],
  ]) {
    await page.route('**/v1/auth/login-sessions', (route) => route.fulfill({ status: 401, json: { code: 'INVALID_CREDENTIALS', message: reason } }));
    await page.goto(server.url('login'));
    await page.getByLabel('Organization (optional)', { exact: true }).fill(organization);
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill('synthetic-password');
    await page.getByRole('button', { name: 'Sign in to the console', exact: true }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Check your organization, username and password');
    messages.push(await alert.innerText());
    await expect(page.locator('body')).not.toContainText(reason);
  }
  expect(new Set(messages).size).toBe(1);
});
