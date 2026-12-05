import { expect as baseExpect } from '@playwright/test';
import { test } from '../harness.mjs';
import manifest from './console-operations.manifest.ts';

test.use({ pageEndpoints: manifest.endpoints });

test('console operations settles when reopened with a paused clock and a delayed route chunk', async ({ parity }) => {
  const { page } = parity;
  const variants = { 'ops.list': 'with-running' };
  await parity.open(manifest.route, variants);

  const time = new Date('2026-06-01T12:00:00Z');
  await page.clock.install({ time: new Date(time.getTime() - 1000) });
  await page.clock.pauseAt(time);

  // Let React commit the loading fallback before the lazy module arrives.
  // This reproduces the timing under load without relying on a slow runner.
  const busy = page.locator('main section[aria-busy="true"]');
  await page.route('**/assets/consoleOperations-*.js', async (route) => {
    await baseExpect(busy).toBeVisible();
    await route.continue();
  }, { times: 1 });

  await parity.open(manifest.route, variants);
  await baseExpect(busy).toHaveCount(0);
  await baseExpect(page.locator('.console-operations')).toBeVisible();
});
