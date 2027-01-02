import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import manifest, { provider, providerPath } from './console-ai-provider-page.manifest.ts';
import { test, expect } from '../harness.mjs';
import * as check from '../checks.mjs';
import { consumeResourceDiagnostic } from '../resource-diagnostics.mjs';

const bundles = Object.fromEntries(['es', 'en'].map((locale) => [locale,
  JSON.parse(readFileSync(new URL(`../../../src/locales/${locale}/pages.console-ai-provider-page.json`, import.meta.url), 'utf8')),
]));
const surface = (parity) => parity.page.getByTestId('console-ai-provider-page');
const copy = (parity) => bundles[parity.locale];
const writes = (parity) => parity.network.requests.filter(({ method, path }) => method === 'PUT' && path === providerPath);
const endpoint = (parity) => surface(parity).getByRole('textbox', { name: copy(parity).fields.endpoint, exact: true });
const saveButton = (parity) => surface(parity).getByRole('button', { name: copy(parity).save, exact: true });
async function ready(parity) { await expect(endpoint(parity)).toHaveValue(provider.endpoint); }

for (const role of manifest.roles) for (const locale of ['es', 'en']) for (const width of [375, 768, 1280]) {
  test.describe(`console-ai-provider-page | ${role} | ${locale} | ${width}`, () => {
    test.use({ role, locale, viewport: { width, height: 900 }, pageEndpoints: manifest.endpoints });
    test.beforeEach(async ({ parity }) => {
      const injected = [];
      parity.page.on('response', (response) => {
        if (new URL(response.url()).pathname === providerPath && response.status() >= 400) injected.push({ url: response.url(), kind: String(response.status()) });
      });
      parity.page.on('requestfailed', (request) => {
        if (new URL(request.url()).pathname === providerPath) injected.push({ url: request.url(), kind: 'network' });
      });
      parity.page.on('console', (message) => {
        if (message.type() !== 'error' || !consumeResourceDiagnostic(message.text(), message.location().url, injected)) return;
        const index = parity.faults.indexOf(`console.error: ${message.text()}`);
        if (index >= 0) parity.faults.splice(index, 1);
      });
    });
    test('data', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity);
      await expect(surface(parity).getByRole('combobox', { name: copy(parity).fields.secret, exact: true })).toContainText(provider.secretRef.workspaceSecret);
      await expect(surface(parity).getByRole('combobox', { name: copy(parity).fields.defaultModel, exact: true })).toContainText(provider.defaultModel);
      await expect(surface(parity).locator('input[type="password"]')).toHaveCount(0);
      expect(writes(parity)).toEqual([]);
      await check.assertLocale(parity);
    });
    test('action', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity);
      await saveButton(parity).click();
      await expect(surface(parity).getByText(copy(parity).saved, { exact: true })).toBeVisible();
      expect(writes(parity)).toEqual([{ method: 'PUT', path: providerPath, body: provider }]);
    });
    test('error-empty', async ({ parity }) => {
      await parity.open(manifest.route, { 'ai-provider.get': 'empty' });
      await expect(surface(parity).getByTestId('ai-provider-none')).toBeVisible();
      await check.assertLocale(parity); await check.assertAccessibility(parity);
      for (const variant of ['403', '500', 'network']) {
        await parity.open(manifest.route, { 'ai-provider.get': variant });
        await expect(surface(parity).getByRole('heading', { name: copy(parity).loadError, exact: true })).toBeVisible();
        await check.assertLocale(parity); await check.assertAccessibility(parity);
      }
      for (const [variant, key] of [['secret-missing', 'secretNotFound'], ['endpoint-blocked', 'endpointBlocked']]) {
        await parity.open(manifest.route, { 'ai-provider.save': variant }); await ready(parity);
        await endpoint(parity).fill('https://typed.example.test');
        await saveButton(parity).click();
        await expect(surface(parity).getByText(copy(parity).errors[key], { exact: true })).toBeVisible();
        await expect(endpoint(parity)).toHaveValue('https://typed.example.test');
        await check.assertAccessibility(parity);
      }
    });
    test('accessibility', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity); await check.assertAccessibility(parity);
      await endpoint(parity).focus(); await parity.page.keyboard.press('Enter');
      await expect(surface(parity).getByText(copy(parity).saved, { exact: true })).toBeVisible();
      expect(writes(parity)).toHaveLength(1);
    });
    test('runtime-health', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity); await check.assertRuntimeHealth(parity);
    });
    test('responsive', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity); await check.assertResponsive(parity, width);
    });
    test('visual-review', async ({ parity }, info) => {
      for (const variant of ['success', 'empty', '500']) {
        await parity.open(manifest.route, { 'ai-provider.get': variant });
        if (variant === 'success') await ready(parity);
        else if (variant === 'empty') await expect(surface(parity).getByTestId('ai-provider-none')).toBeVisible();
        else await expect(surface(parity).getByRole('heading', { level: 2 })).toBeVisible();
        await check.assertLocale(parity);
        const body = await parity.page.screenshot({ fullPage: true, animations: 'disabled' });
        await info.attach(`${variant}-${locale}-sha256-${createHash('sha256').update(body).digest('hex')}`, { body, contentType: 'image/png' });
      }
    });
    test('kit-conformance', async ({ parity }) => {
      await parity.open(manifest.route); await ready(parity); await check.kitConformance(manifest); await check.assertLocale(parity);
    });
  });
}

for (const locale of ['es', 'en']) {
  test.describe(`price currency confirmation | ${locale}`, () => {
    test.use({ role: 'tenant_admin', locale, viewport: { width: 375, height: 900 }, pageEndpoints: manifest.endpoints });
    test('keyboard cancellation preserves the currency and restores focus', async ({ parity }) => {
      await parity.open(manifest.route, { 'ai-provider.prices': 'unfixed' });
      const form = surface(parity).getByTestId('ai-price-form');
      await form.getByRole('textbox', { name: copy(parity).prices.input, exact: true }).fill('0');
      const save = form.getByRole('button', { name: copy(parity).prices.save, exact: true });
      await save.focus(); await parity.page.keyboard.press('Enter');
      const dialog = parity.page.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(copy(parity).prices.confirmCurrency.replace('{currency}', 'USD'));
      await expect(dialog).toContainText(copy(parity).prices.confirmFree);
      await check.assertAccessibility(parity);
      await dialog.getByRole('button', { name: copy(parity).connections.cancel, exact: true }).focus();
      await parity.page.keyboard.press('Enter');
      await expect(dialog).toHaveCount(0); await expect(save).toBeFocused();
      expect(parity.network.requests.filter(({ method, path }) => method === 'PUT' && path.endsWith('/llm-usage/prices'))).toEqual([]);
      await expect(form.getByRole('textbox', { name: copy(parity).prices.input, exact: true })).toHaveValue('0');
      await check.assertResponsive(parity, 375);
    });
  });
}
