import manifest, { activationPath } from './console-functions-page.manifest.ts';
import { test, expect } from '../harness.mjs';
import * as check from '../checks.mjs';
import { button, calls, copy, detailPath, openTab, screenshot, select, surface } from './console-functions-page.support.mjs';

for (const locale of ['en', 'es']) for (const width of [375, 768, 1280]) {
  test.describe(`Function Internet access ${locale} ${width}`, () => {
    test.use({ role: 'workspace_admin', locale, viewport: { width, height: 900 }, pageEndpoints: manifest.endpoints });
    test('names hosts with localized guidance and keeps the form accessible at each viewport', { tag: '@migration-behavior' }, async ({ parity }, info) => {
      const c = copy(parity);
      await parity.open(manifest.route, { 'functions-detail': 'python-detail', 'functions-builds': 'build-succeeded', 'functions-update': 'update-accepted-build' });
      await select(parity);
      await expect(surface(parity).getByText(c.internet.none, { exact: true })).toBeVisible();
      await openTab(parity, 'deploy');
      const form = surface(parity).getByTestId('functions-deploy');
      const input = form.getByRole('textbox', { name: c.internet.names, exact: true });
      await input.fill('api.synthetic.test\nother.synthetic.test');
      await input.fill('other.synthetic.test');
      await expect(form.getByText(c.internet.limits, { exact: true })).toBeVisible();
      await expect(form.getByText(c.internet.behavior, { exact: true })).toBeVisible();
      await check.assertAccessibility(parity);
      await check.assertResponsive(parity, width);
      await screenshot(parity, info, 'function-internet-access');
      await button(parity, c.form.update).click();
      await expect(surface(parity).getByTestId('functions-deploy-result')).toBeVisible();
      const patch = calls(parity).find(({ method, path }) => method === 'PATCH' && path === detailPath);
      expect(patch.body.execution.allowedHosts).toEqual(['other.synthetic.test']);
      await parity.page.route(`**${activationPath()}/result`, route => route.fulfill({ json: {
        activationId: 'synthetic-activation-1', contentType: 'application/json', result: { error: 'HTTP_TIMEOUT' },
      } }));
      await openTab(parity, 'activations');
      await surface(parity).getByTestId('functions-activations').getByRole('radio').first().check();
      await expect(surface(parity).getByTestId('functions-activation-result')).toContainText(c.internet.errors.HTTP_TIMEOUT);
      await check.assertAccessibility(parity);
      await check.assertResponsive(parity, width);
      await screenshot(parity, info, 'function-http-timeout');
    });
  });
}
