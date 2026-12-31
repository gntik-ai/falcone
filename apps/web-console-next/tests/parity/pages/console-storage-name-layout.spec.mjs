import { expect } from '@playwright/test';
import { test } from '../harness.mjs';
import { installKafkaHarness } from './console-kafka-page.support.mjs';
import { mockInventory, paths } from './console-kafka-page.manifest.ts';
import { installStorageHarness } from './console-storage-page.support.mjs';
import { bucket, bucketsPath, objectsPath, mockBuckets, mockObjects } from './console-storage-page.manifest.ts';

test.use({ role: 'superadmin', locale: 'en', pageEndpoints: {} });

test('Storage names remain readable on at most two lines at desktop widths', async ({ parity }) => {
  const harness = await installStorageHarness(parity);
  const name = 'abcdefghijklmnopqrstuvwxyz0123456789.txt';
  expect(name).toHaveLength(40);
  const objects = mockObjects();
  const responses = new Map([
    [new URL(bucketsPath, 'http://local').pathname, mockBuckets({ items: [{ ...bucket, bucketName: name }] })],
    [new URL(objectsPath, 'http://local').pathname, mockObjects({ items: [
      { ...objects.items[0], objectKey: name, etag: '0123456789abcdef0123456789abcdef' },
      { ...objects.items[0], resourceId: 'res_obj_review', objectKey: 'ux-review.txt' },
    ] })],
  ]);
  await parity.page.route('**/v1/storage/**', async (route) => {
    const response = responses.get(new URL(route.request().url()).pathname);
    if (!response) return route.fallback();
    parity.network.supplied.push(JSON.stringify(response));
    await route.fulfill({ json: response });
  });

  for (const width of [1280, 1440, 1920, 2400]) {
    await parity.page.setViewportSize({ width, height: 900 });
    await harness.open();
    const bucketName = parity.page.getByRole('button', { name, exact: true });
    await expect(bucketName).toBeVisible();
    await bucketName.click();
    const objectTable = parity.page.getByRole('table').filter({ has: parity.page.getByRole('columnheader', { name: 'Key', exact: true }) });
    await expect(objectTable.getByRole('button', { name, exact: true })).toBeVisible();
    await parity.page.evaluate(() => document.fonts.ready);
    for (const [label, button] of [
      ['bucket', parity.page.locator('.storage-bucket-name button')],
      ['40-character object key', objectTable.getByRole('button', { name, exact: true })],
      ['ux-review.txt object key', objectTable.getByRole('button', { name: 'ux-review.txt', exact: true })],
    ]) {
      const layout = await button.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = [...new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top)))];
        const region = element.closest('table')?.parentElement;
        if (!region || !['auto', 'scroll'].includes(getComputedStyle(region).overflowX)) throw new Error('Table scroll container not found');
        return { lines: lines.length, overflow: region.scrollWidth - region.clientWidth };
      });
      expect.soft(layout.lines).toBeGreaterThan(0);
      expect.soft(layout.lines, `${label} at ${width}px must be readable on one or two lines`).toBeLessThanOrEqual(2);
      if (width >= 1440) expect.soft(layout.overflow, `${label} at ${width}px must fit without sideways scrolling`).toBeLessThanOrEqual(1);
    }
    if (width >= 1440) await expectRowActions(parity.page.locator('.storage-bucket-name').locator('..').locator('..'), ['Export', 'Delete']);
  }

  const longBucket = 'b'.repeat(63), longKey = `documents/${'x'.repeat(79)}.txt`;
  expect(longKey).toHaveLength(93);
  responses.set(new URL(bucketsPath, 'http://local').pathname, mockBuckets({ items: [{ ...bucket, bucketName: longBucket }] }));
  responses.set(new URL(objectsPath, 'http://local').pathname, mockObjects({ items: [{ ...objects.items[0], objectKey: longKey, etag: '0123456789abcdef0123456789abcdef' }] }));
  for (const width of [1280, 1440]) {
    await parity.page.setViewportSize({ width, height: 900 });
    await harness.open();
    await parity.page.getByRole('button', { name: longBucket, exact: true }).click();
    const key = parity.page.getByRole('button', { name: longKey, exact: true });
    await expect(key).toBeVisible();
    await expectRowActions(parity.page.locator('.storage-bucket-name').locator('..').locator('..'), ['Export', 'Delete']);
    if (width === 1440) {
      expect(await key.evaluate((element) => {
        const region = element.closest('table').parentElement;
        return region.scrollWidth - region.clientWidth;
      })).toBeLessThanOrEqual(1);
    }
  }
});

async function expectRowActions(row, labels = ['Delete']) {
  for (const label of labels) {
    const action = row.getByRole('button').filter({ hasText: label });
    await expect(action).toHaveCount(1);
    const visible = await action.evaluate((element) => {
      const region = element.closest('table')?.parentElement;
      if (!region || !['auto', 'scroll'].includes(getComputedStyle(region).overflowX)) throw new Error('Table scroll container not found');
      const bounds = region.getBoundingClientRect(), button = element.getBoundingClientRect();
      return button.left >= bounds.left && button.right <= bounds.left + region.clientWidth;
    });
    expect(visible, 'Row action must fit inside the visible scroll region').toBe(true);
  }
}

test('Kafka topic names and row actions fit at desktop widths', async ({ parity }) => {
  const harness = await installKafkaHarness(parity);
  const name = 'abcdefghijklmnopqrstuvwxyz0123456789.txt';
  expect(name).toHaveLength(40);
  const inventory = mockInventory();
  inventory.items[0].topicName = name;
  inventory.items[0].physicalTopicName = `evt.12345678-1234-1234-1234-123456789abc.${name}`;
  await parity.page.route('**/v1/events/workspaces/*/inventory?*', async (route) => {
    expect(new URL(route.request().url()).pathname).toBe(new URL(paths.inventory, 'http://local').pathname);
    parity.network.supplied.push(JSON.stringify(inventory));
    await route.fulfill({ json: inventory });
  });
  for (const width of [1280, 1440, 1920, 2400]) {
    await parity.page.setViewportSize({ width, height: 900 });
    await harness.open();
    const button = parity.page.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    await parity.page.evaluate(() => document.fonts.ready);
    const lines = await button.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top))).size;
    });
    expect(lines).toBeGreaterThan(0);
    expect(lines).toBeLessThanOrEqual(2);
    if (width >= 1440) await expectRowActions(button.locator('..').locator('..').locator('..'));
  }
});
