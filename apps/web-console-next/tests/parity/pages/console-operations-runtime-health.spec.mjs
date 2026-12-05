import { errors } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import manifest from './console-operations.manifest.ts';
import { test, expect } from '../harness.mjs';

test.use({
  role: 'workspace_viewer',
  locale: 'es',
  viewport: { width: 375, height: 900 },
  pageEndpoints: manifest.endpoints,
});

test('operations settles on initial navigation with the parity clock paused', async ({ parity, server }) => {
  const { page } = parity;
  const build = JSON.parse(await readFile(new URL('../../../dist/.vite/manifest.json', import.meta.url), 'utf8'));
  const operationsPage = build['src/pages/consoleOperations.tsx'];

  // Let the loading section render before the local lazy page chunk arrives.
  if (operationsPage?.isDynamicEntry) {
    await page.route(server.url(operationsPage.file), async (route) => {
      try {
        await page.locator('main section[aria-busy="true"]').waitFor({ timeout: 3000 });
      } catch (error) {
        // Release the chunk even if navigation no longer renders a loading section.
        if (!(error instanceof errors.TimeoutError)) throw error;
      } finally {
        await route.fallback();
      }
    });
  }

  const time = new Date('2026-06-01T12:00:00Z');
  await page.clock.install({ time: new Date(time.getTime() - 1000) });
  await page.clock.pauseAt(time);

  await parity.open(manifest.route, { 'ops.list': 'with-running' });
  await expect(page.locator('.console-operations')).toBeVisible();
});
