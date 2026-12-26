import { readFileSync } from 'node:fs';
import { test, expect } from '../parity/harness.mjs';
import AxeBuilder from '@axe-core/playwright';
import { assertRuntimeHealth } from '../parity/checks.mjs';
import { runEndpoints } from '../parity/pages/console-flow-run-page.manifest.ts';

test.use({ locale: 'en', pageEndpoints: runEndpoints });

const copy = JSON.parse(readFileSync(new URL('../../src/locales/en/pages.console-flow-run-page.json', import.meta.url), 'utf8'));

test('a failed step on the run page shows its code and says what went wrong', async ({ parity }, info) => {
  const page = parity.page;
  const base = '/v1/flows/workspaces/synthetic-workspace/flows';
  await page.route('**/v1/flows/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `${base}/failed-flow/executions/failed-run`) return route.fulfill({ json: { executionId: 'failed-run', workflowId: 'failed-flow', status: 'Failed', input: {}, result: null,
      nodes: [{ nodeId: 'call', status: 'failed', attempts: [], error: { code: 'HOST_NOT_FOUND', message: 'HOST_NOT_FOUND' } }] } });
    if (path === `${base}/failed-flow`) return route.fulfill({ json: { flowId: 'failed-flow', name: 'Failed flow', definition: { apiVersion: 'v1.0', nodes: [{ id: 'call', type: 'task', taskType: 'http.request', input: {} }] } } });
    return route.fallback();
  });
  await parity.open('/console/flows/failed-flow/runs/failed-run');
  await page.locator('.react-flow__node[data-id="call"]').click();
  const error = page.getByTestId('run-node-error');
  await expect(error.getByText('HOST_NOT_FOUND', { exact: true })).toBeVisible();
  await expect(error.getByTestId('run-node-error-explanation')).toHaveText(copy.stepError.HOST_NOT_FOUND);
  expect((await new AxeBuilder({ page }).include('[data-testid="run-node-error"]').analyze()).violations).toEqual([]);
  await info.attach('failed-step', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await assertRuntimeHealth(parity);
});
