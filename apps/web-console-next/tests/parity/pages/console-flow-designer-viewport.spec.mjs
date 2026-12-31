import { test, expect } from '../harness.mjs';
import manifest, { flowRecord, versionPath } from './console-flow-designer-page.manifest.ts';

test.use({ role: 'superadmin', locale: 'en', pageEndpoints: manifest.endpoints });

test('flow designer canvas has non-zero width at phone, tablet and desktop viewports', async ({ parity }) => {
  for (const width of [360, 768, 1024]) {
    await parity.page.setViewportSize({ width, height: 900 });
    await parity.open(manifest.route);
    await expect(parity.page.getByRole('heading', { name: flowRecord.name, exact: true })).toBeVisible();
    await expect(parity.page.locator('.react-flow__node')).toHaveCount(flowRecord.definition.nodes.length);

    const canvas = parity.page.locator('.designer-canvas');
    await expect(canvas).toBeAttached();
    await expect.soft(await canvas.evaluate((element) => element.getBoundingClientRect().width),
      `The flow designer canvas must have non-zero width at a ${width}px viewport so its nodes are visible`).toBeGreaterThan(0);
  }
});

for (const width of [360, 1280]) test(`published secret is visible outside the starts scroll box at ${width}px`, async ({ parity }) => {
  await parity.page.setViewportSize({ width, height: 900 });
  await parity.page.route(url => url.pathname === versionPath, route => route.fulfill({ json: {
    flowId: 'f1', version: 2, triggers: { publicWebhooks: [{ triggerId: 'address1', address: '/v1/flow-hooks/address1', secret: 'publish-response-secret' }] },
  } }));
  await parity.open(manifest.route);
  await expect(parity.page.getByTestId('publish-button')).toBeVisible();
  await expect(parity.page.getByRole('region', { name: 'Published starts', exact: true })).toHaveCount(0);
  await expect(parity.page.locator('div[tabindex="0"][aria-label="How this flow starts"]')).toHaveCount(0);
  await parity.page.getByTestId('publish-button').click();
  const dialog = parity.page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  for (const locator of [dialog.getByText('publish-response-secret', { exact: true }), dialog.getByText('Copy this secret now. It is shown only once and cannot be retrieved later.', { exact: true }), dialog.getByText(/http.*\/v1\/flow-hooks\/address1/)]) {
    await expect(locator).toBeInViewport({ ratio: 1 });
    expect(await locator.evaluate(element => {
      const box = element.getBoundingClientRect();
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowY)) {
          const bounds = parent.getBoundingClientRect();
          if (box.top < bounds.top || box.bottom > bounds.bottom) return false;
        }
      }
      return true;
    })).toBe(true);
  }
  await dialog.getByRole('button', { name: 'Hide secret' }).click();
  if (width === 1280) for (const name of ['Task types', 'Node properties']) {
    const box = await parity.page.getByRole('complementary', { name, exact: true }).boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(320);
    expect(box.y + 320).toBeLessThanOrEqual(900);
  }
});
