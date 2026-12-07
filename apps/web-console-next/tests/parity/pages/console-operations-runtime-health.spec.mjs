import { expect as baseExpect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import manifest from './console-operations.manifest.ts';
import { test, expect } from '../harness.mjs';

test.use({
  role: 'workspace_viewer',
  locale: 'es',
  viewport: { width: 375, height: 900 },
  pageEndpoints: manifest.endpoints,
});

test('operations settles on initial navigation and reload with the parity clock paused', async ({ parity, server }) => {
  const { page } = parity;
  const build = JSON.parse(await readFile(new URL('../../../dist/.vite/manifest.json', import.meta.url), 'utf8'));
  const operationsPage = build['src/pages/consoleOperations.tsx'];

  expect(operationsPage?.isDynamicEntry).toBe(true);

  // Hold the lazy chunk until the loading section is visible on each navigation.
  const busy = page.locator('main section[aria-busy="true"]');
  let delayedLoads = 0;
  await page.route(server.url(operationsPage.file), async (route) => {
    try {
      await baseExpect(busy).toBeVisible();
      delayedLoads += 1;
    } finally {
      await route.fallback();
    }
  });

  const time = new Date('2026-06-01T12:00:00Z');
  await page.clock.install({ time: new Date(time.getTime() - 1000) });
  await page.clock.pauseAt(time);

  for (const [index, variant] of ['with-running', 'all-completed'].entries()) {
    await parity.open(manifest.route, { 'ops.list': variant });
    expect(delayedLoads).toBe(index + 1);
    await expect(page.locator('.console-operations')).toBeVisible();
  }
});
