import { readFileSync } from 'node:fs';
import { test, expect } from '../harness.mjs';
import * as check from '../checks.mjs';
import { overviewEndpoints } from './overview.manifest.ts';
import registry, { functionEndpoints } from './console-function-registry-page.manifest.ts';
import manage, { functionsEndpoints } from './console-functions-page.manifest.ts';
import quick, { functionsDataEndpoints } from './console-functions-data-page.manifest.ts';

const catalogs = (locale) => ['function-registry', 'functions', 'functions-data'].map((name) => JSON.parse(readFileSync(new URL(`../../../src/locales/${locale}/pages.console-${name}-page.json`, import.meta.url), 'utf8')));
for (const locale of ['es', 'en']) for (const width of [375, 768, 1280]) {
  test.describe(`issue2446-navigation | workspace_admin | ${locale} | ${width}`, () => {
    test.use({ role: 'workspace_admin', locale, viewport: { width, height: 900 }, pageEndpoints: {
      ...overviewEndpoints, ...functionEndpoints, ...functionsDataEndpoints,
      'functions-inventory': functionsEndpoints['functions-inventory'],
    } });
    test('keyboard page choices, native copy, accessibility and small screens', async ({ parity }, info) => {
      const [registryCopy, manageCopy, quickCopy] = catalogs(locale);
      await parity.open(registry.route);
      for (const [current, copy, destinations, next] of [
        [registry, registryCopy, [manage, quick], manage],
        [manage, manageCopy, [registry, quick], quick],
        [quick, quickCopy, [registry, manage], registry],
      ]) {
        const page = parity.page;
        await expect(page.getByRole('heading', { name: copy.title, exact: true })).toBeVisible();
        const surface = page.locator('main');
        await expect(surface).not.toContainText(/knative|openwhisk/i);
        for (const destination of destinations) await expect(surface.locator(`a[href="${destination.route}"]`)).toHaveCount(1);
        if (current === quick) await expect(surface.getByRole('button', { name: quickCopy.invoke, exact: true })).toBeDisabled();
        await check.assertAccessibility(parity);
        await check.assertResponsive(parity, width);
        await info.attach(`function-page-${current.route.replaceAll('/', '-')}-${locale}-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
        const link = surface.locator(`a[href="${next.route}"]`);
        await link.focus(); await expect(link).toBeFocused();
        await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
        await expect(link).toBeFocused(); await page.keyboard.press('Enter');
        await expect(page).toHaveURL(new RegExp(`${next.route}$`));
      }
      await check.assertRuntimeHealth(parity);
    });
  });
}
