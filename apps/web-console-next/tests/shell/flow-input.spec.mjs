import { test, expect } from '../parity/harness.mjs';
import AxeBuilder from '@axe-core/playwright';
import { assertRuntimeHealth } from '../parity/checks.mjs';
import { flowsEndpoints } from '../parity/pages/console-flows-page.manifest.ts';

test.use({ locale: 'en', pageEndpoints: flowsEndpoints });

test('start a published flow with input and see its input and result on the run page', async ({ parity }, info) => {
  const page = parity.page;
  const base = '/v1/flows/workspaces/synthetic-workspace/flows';
  let input;
  await page.route('**/v1/flows/**', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === base) return route.fulfill({ json: { items: [{ flowId: 'input-flow', name: 'Input flow', publishedVersion: 1 }] } });
    if (request.method() === 'GET' && path === `${base}/input-flow/schedule`) return route.fulfill({ json: { paused: false, cron: [], nextActionTimes: [], starts: [] } });
    if (request.method() === 'GET' && path === `${base}/input-flow/webhooks`) return route.fulfill({ json: { items: [] } });
    if (path === `${base}/input-flow/versions/1`) return route.fulfill({ json: { definition: { inputs: { message: { type: 'string', required: true, description: 'Message to send' }, amount: { type: 'number' }, offset: { type: 'number' } } } } });
    if (path === `${base}/input-flow/executions` && request.method() === 'POST') {
      input = request.postDataJSON().input;
      return route.fulfill({ json: { executionId: 'input-run' } });
    }
    if (path === `${base}/input-flow/executions/input-run`) return route.fulfill({ json: { executionId: 'input-run', workflowId: 'input-flow', status: 'Completed', input, result: { received: input.message }, nodes: [] } });
    if (path === `${base}/input-flow`) return route.fulfill({ json: { flowId: 'input-flow', name: 'Input flow', definition: { apiVersion: 'v1.0', nodes: [] } } });
    return route.fallback();
  });
  await parity.open('/console/flows');
  await page.getByRole('button', { name: 'Run now Input flow' }).click();
  await page.getByLabel('message *').fill('Browser input');
  await page.getByLabel('amount', { exact: true }).pressSequentially('1.05');
  await page.getByLabel('offset', { exact: true }).pressSequentially('-0.5');
  await expect(page.getByLabel('amount', { exact: true })).toHaveValue('1.05');
  await expect(page.getByLabel('offset', { exact: true })).toHaveValue('-0.5');
  const dialog = page.getByRole('alertdialog');
  await expect(page.getByLabel('message *')).toHaveAttribute('aria-required', 'true');
  expect((await new AxeBuilder({ page }).include('[role="alertdialog"]').analyze()).violations).toEqual([]);
  await info.attach('run-input-dialog', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  await dialog.getByRole('button', { name: 'Run now', exact: true }).click();
  await expect(page.getByRole('link', { name: 'View run' })).toBeVisible();
  expect(input).toEqual({ message: 'Browser input', amount: 1.05, offset: -0.5 });
  await page.getByRole('link', { name: 'View run' }).click();
  await expect(page.getByTestId('run-input')).toContainText('Browser input');
  await expect(page.getByTestId('run-result')).toContainText('Browser input');
  await info.attach('run-input-and-result', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  const localValues = await page.evaluate(() => JSON.stringify(localStorage));
  expect(localValues).not.toContain('Browser input');
  await assertRuntimeHealth(parity);
});
