import { overviewEndpoints } from './overview.manifest.ts';
import manifest, { runtimePath } from './consoleRuntime.manifest.ts';
import { test, expect } from '../harness.mjs';
import * as check from '../checks.mjs';
import es from '../../../src/locales/es/pages.console-runtime-page.json' with { type: 'json' };
import en from '../../../src/locales/en/pages.console-runtime-page.json' with { type: 'json' };

for (const locale of ['es', 'en']) for (const width of [375, 768, 1280]) {
  test.describe(`consoleRuntime | platform_auditor | ${locale} | ${width}`, () => {
    test.use({ role: 'platform_auditor', locale, viewport: { width, height: 900 }, pageEndpoints: { ...overviewEndpoints, ...manifest.endpoints } });
    test('data', async ({ parity }) => {
      await parity.open(manifest.route);
      const copy = locale === 'es' ? es : en;
      await expect(parity.page.locator('.console-runtime [role="status"]')).toHaveText(copy.nativeStatusAbsent);
      await expect(parity.page.locator('.console-runtime')).not.toContainText(/knative|openwhisk/i);
      expect(parity.network.requests.filter(({ path }) => path === runtimePath)).toEqual([]);
    });
    test('action', async ({ parity }) => {
      await parity.open(manifest.route);
      const copy = locale === 'es' ? es : en;
      const link = parity.page.getByRole('link', { name: copy.inspectFunctions, exact: true });
      await expect(parity.page.getByRole('link', { name: copy.inspectHostedMcp, exact: true })).toHaveAttribute('href', '/console/mcp/servers');
      await expect(link).toHaveAttribute('href', '/console/functions');
      await link.focus(); await expect(link).toBeFocused();
    });
    test('error-empty', async ({ parity }) => {
      await parity.open(manifest.route, { runtime: 'knative-unavailable-external' });
      await expect(parity.page.locator('.console-runtime [role="status"]')).toHaveText((locale === 'es' ? es : en).nativeStatusAbsent);
      await expect(parity.page.locator('.console-runtime [data-tone="warning"]')).toHaveCount(0);
    });
    test('accessibility', async ({ parity }) => { await check.accessibility(parity, manifest); });
    test('responsive', async ({ parity }) => { await parity.open(manifest.route); await check.assertResponsive(parity, width); });
    test('runtime-health', async ({ parity }) => { await check.runtimeHealth(parity, manifest); });
    test('kit-conformance', async () => { await check.kitConformance(manifest); });
    test('visual-review', async ({ parity }, info) => { await check.visualReview(parity, manifest, info); });
  });
}
