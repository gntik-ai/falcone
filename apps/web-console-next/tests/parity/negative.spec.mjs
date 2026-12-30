// This suite is selected only by verify-negatives.mjs. Every case must fail.
import { test, expect } from './harness.mjs';
import manifest, { overviewEndpoints } from './pages/overview.manifest.ts';
import * as check from './checks.mjs';
import { expect as helperExpect } from './settled-expect.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.use({ pageEndpoints: overviewEndpoints });

const seedText = async (page, text, attribute) => page.evaluate(({ text, attribute }) => {
  const node = document.createElement('button');
  if (attribute) { node.setAttribute(attribute, text); node.textContent = 'synthetic-control'; } else node.textContent = text;
  document.querySelector('main').append(node);
}, { text, attribute });

test('unmatched request names method and path', async ({ parity }) => {
  await parity.open(manifest.route);
  const result = await parity.page.evaluate(async () => {
    const res = await fetch('/v1/synthetic-unmatched', { method: 'POST' });
    return { status: res.status, body: await res.json() };
  });
  expect(result).toEqual({ status: 404, body: { error_msg: '404 Route Not Found' } });
  // No explicit unmatched assertion: automatic teardown must fail this test.
});
for (const fault of ['console.error', 'pageerror', 'unhandledrejection', 'securitypolicyviolation', 'React #426']) {
  test(`runtime-health ${fault}`, async ({ parity }) => {
    await parity.open(manifest.route);
    await parity.page.evaluate((fault) => {
      if (fault === 'console.error') console.error('synthetic-console-error');
      if (fault === 'pageerror') setTimeout(() => { throw new Error('synthetic-page-error'); }, 0);
      if (fault === 'unhandledrejection') Promise.reject(new Error('synthetic-rejection'));
      if (fault === 'securitypolicyviolation') document.dispatchEvent(new SecurityPolicyViolationEvent('securitypolicyviolation', { violatedDirective: 'synthetic-directive' }));
      if (fault === 'React #426') console.warn('Minified React error #426');
    }, fault);
    await parity.page.waitForTimeout(50);
    await check.assertRuntimeHealth(parity);
  });
}
test('accessibility serious violation', async ({ parity }) => {
  await parity.open(manifest.route);
  await parity.page.evaluate(() => { const image = document.createElement('img'); image.src = '/favicon.ico'; document.querySelector('main').append(image); });
  await check.assertAccessibility(parity);
});
test('data missing manifest field', async ({ parity }) => {
  await check.data(parity, { ...manifest, data: [{ name: 'synthetic missing field', locator: '#synthetic-missing' }] });
});
for (const field of ['method', 'path', 'body']) {
  test(`action wrong ${field}`, async ({ parity }) => {
    const action = structuredClone(manifest.actions[0]);
    action.expected[field] = field === 'body' ? { refreshToken: 'synthetic-wrong' } : field === 'method' ? 'POST' : '/v1/synthetic-wrong';
    await check.action(parity, { ...manifest, actions: [action] });
  });
}
test('error-empty missing declared state', async ({ parity }) => {
  await check.errorEmpty(parity, { ...manifest, states: [{ fixture: 'workspaces', variant: 'empty', locator: '#synthetic-missing' }] });
});
test('responsive 400px at 375px', async ({ parity }) => {
  await parity.open(manifest.route);
  await parity.page.evaluate(() => { const node = document.createElement('div'); node.style.width = '400px'; node.textContent = 'synthetic-overflow'; document.body.append(node); });
  await check.assertResponsive(parity, 375);
});
test('visual-review one pixel differs', async ({ parity }, info) => {
  await check.visualReview(parity, manifest, info, async () => {
    await parity.page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1;
      canvas.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;z-index:99999';
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 1, 1); document.body.append(canvas);
    });
  });
});
for (const [name, text, attribute] of [
  ['catalogue', 'This page will be available soon.'], ['raw key', 'overview.missing'], ['kit copy', 'Search...'],
  ['accessible name', 'User menu', 'aria-label'], ['title', 'User menu', 'title'], ['placeholder', 'User menu', 'placeholder'],
]) test(`locale ${name}`, async ({ parity }) => {
  await parity.open(manifest.route);
  await seedText(parity.page, text, attribute);
  await check.assertLocale(parity);
});
// Sample text that is absent at open() and appears afterwards, as a DataTable without rows would show it. The harness
// must notice without any explicit assertion in the journey.
test('sample-data appears only after open', async ({ parity }) => {
  await parity.open(manifest.route);
  await seedText(parity.page, 'orders-api');
  // No explicit assertion: the harness checks the settled state before teardown.
});
// The sample text in the cases below is on screen only for a moment: a timer removes it LIFETIME ms after it appears, and
// the journey then waits for it to be gone. Teardown therefore sees a clean page, and only the check that runs right
// after the assertion or action under test can see the text. A harness that does not instrument that step lets the case pass.
const LIFETIME = 500;
const showBriefly = (page, text) => page.evaluate(({ text, lifetime }) => {
  const cell = document.createElement('p');
  cell.textContent = text;
  document.querySelector('main').append(cell);
  setTimeout(() => cell.remove(), lifetime);
}, { text, lifetime: LIFETIME });
const gone = (page) => page.waitForTimeout(LIFETIME + 300);
// A control that shows the sample text when the journey operates it, and removes it again after LIFETIME ms.
const installTrigger = (page, text, { event, tag = 'button', style = '', parent = 'main' }) => page.evaluate(({ text, event, tag, style, parent, lifetime }) => {
  const reveal = () => { const cell = document.createElement('p'); cell.textContent = text; document.querySelector('main').append(cell); setTimeout(() => cell.remove(), lifetime); };
  if (event === 'keydown') { document.addEventListener('keydown', reveal, { once: true }); return; }
  const trigger = document.createElement(tag);
  trigger.textContent = 'synthetic-trigger';
  trigger.style.cssText = style;
  trigger.addEventListener(event, reveal, { once: true });
  document.querySelector(parent).append(trigger);
}, { text, event, tag, style, parent, lifetime: LIFETIME });
test('sample-data after a readiness assertion', async ({ parity }) => {
  await parity.open(manifest.route);
  await showBriefly(parity.page, 'billing-sync-staging');
  await expect(parity.page.locator('main')).toContainText('billing-sync-staging');
  await gone(parity.page);
});
// Journeys import the helpers' expect from settled-expect.mjs, the same guard.
test('sample-data after a shared helper assertion', async ({ parity }) => {
  await parity.open(manifest.route);
  await showBriefly(parity.page, 'webhooks');
  await helperExpect(parity.page.locator('main')).toContainText('webhooks');
  await gone(parity.page);
});
test('sample-data after an action', async ({ parity }) => {
  await parity.open(manifest.route);
  await installTrigger(parity.page, 'webhooks', { event: 'click' });
  await parity.page.getByRole('button', { name: 'synthetic-trigger', exact: true }).click();
  await gone(parity.page);
});
// The journeys also press keys, click by coordinates and poll: every one of those is an action or readiness assertion.
test('sample-data after a keyboard action', async ({ parity }) => {
  await parity.open(manifest.route);
  await installTrigger(parity.page, 'orders-api', { event: 'keydown' });
  await parity.page.keyboard.press('Shift');
  await gone(parity.page);
});
test('sample-data after a mouse action', async ({ parity }) => {
  await parity.open(manifest.route);
  await installTrigger(parity.page, 'billing-sync-staging', { event: 'click', style: 'position:fixed;left:10px;top:10px;width:80px;height:40px;z-index:99999', parent: 'body' });
  await parity.page.mouse.click(20, 20);
  await gone(parity.page);
});
// Focus shows sample text and Escape removes it before the journey ends. Only the check that follows focus() itself can see it.
test('sample-data after a focus action', async ({ parity }) => {
  await parity.open(manifest.route);
  await parity.page.evaluate(() => {
    const field = document.createElement('input');
    field.setAttribute('aria-label', 'synthetic-field');
    let cell;
    field.addEventListener('focus', () => { cell = document.createElement('p'); cell.textContent = 'webhooks'; document.querySelector('main').append(cell); });
    field.addEventListener('keydown', (event) => { if (event.key === 'Escape') cell?.remove(); });
    document.querySelector('main').append(field);
  });
  const field = parity.page.getByLabel('synthetic-field', { exact: true });
  await field.focus();
  await field.press('Escape');
});
test('sample-data after an expect.poll readiness assertion', async ({ parity }) => {
  await parity.open(manifest.route);
  await showBriefly(parity.page, 'nightly-export');
  await expect.poll(async () => parity.page.locator('main').innerText()).toContain('nightly-export');
  await gone(parity.page);
});
test('sample-data in a DataTable cell', async ({ parity }) => {
  await parity.open(manifest.route);
  await parity.page.evaluate(() => {
    document.querySelector('main').insertAdjacentHTML('beforeend', '<table><caption>synthetic</caption><tbody><tr><td>nightly-export</td></tr></tbody></table>');
  });
  await check.assertNoSampleData(parity);
});
test('kit-conformance raw colour', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'parity-colour-'));
  try {
    const file = join(dir, 'page.tsx'); await writeFile(file, '<div className="text-red-500" />');
    await check.kitConformance({ sources: [file] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test.describe('registered page endpoints keep the unmatched-request gate', () => {
  test.use({ pageEndpoints: { ...overviewEndpoints, records: { method: 'GET', path: '/v1/synthetic-records', fixtures: { success: { status: 200, body: { items: [] } } } } } });
  test('unregistered request fails with page endpoints', async ({ parity }) => {
    await parity.open(manifest.route);
    await parity.page.evaluate(() => fetch('/v1/synthetic-page-unregistered'));
    // Automatic teardown must still fail with a registered page fixture.
  });
  test('external request fails even for a registered endpoint path', async ({ parity }) => {
    await parity.open(manifest.route);
    await parity.page.goto('https://synthetic.invalid/v1/synthetic-records');
    // The endpoint path matches, but the origin must still be rejected.
  });
});
