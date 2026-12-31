import { test, expect } from '../harness.mjs';
import manifest, { flowRecord } from './console-flow-designer-page.manifest.ts';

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
