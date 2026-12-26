import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '../parity/harness.mjs';
import { assertRuntimeHealth } from '../parity/checks.mjs';
import { installPostgresHarness } from '../parity/pages/console-postgres-page.support.mjs';
import { paths } from '../parity/pages/console-postgres-page.manifest.ts';

test.use({ role: 'tenant_owner', locale: 'en', pageEndpoints: {} });

test('create a table from the chosen schema with an error shown at its field', async ({ parity, server }, info) => {
  const page = parity.page;
  const harness = await installPostgresHarness(parity, server);
  const bodies = [];
  // Registered after the harness, so it answers the one request the harness does not know.
  await page.route(`**${paths.tables}`, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    bodies.push(request.postDataJSON());
    return route.fulfill({ status: 201, json: { executed: true } });
  });
  await harness.open();
  await page.getByRole('button', { name: 'app_db', exact: true }).click();
  await page.getByRole('button', { name: 'public', exact: true }).click();
  await page.getByRole('button', { name: 'New table', exact: true }).click();
  const dialog = page.getByTestId('pg-new-table');
  await dialog.getByRole('button', { name: 'Create table' }).click();
  await expect(dialog.getByLabel('Table name')).toHaveAccessibleDescription('The table name is required.');
  await dialog.getByLabel('Table name').fill('orders');
  await dialog.getByRole('button', { name: 'Add column' }).click();
  await dialog.getByLabel('Name of column 1').fill('total');
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: 'numeric', exact: true }).click();
  await dialog.getByRole('checkbox', { name: 'May be empty' }).click();
  expect((await new AxeBuilder({ page }).include('[data-testid="pg-new-table"]').analyze()).violations).toEqual([]);
  await info.attach('new-table-dialog', { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
  await dialog.getByRole('button', { name: 'Create table' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Table orders created', { exact: true }).first()).toBeVisible();
  expect(bodies).toEqual([{ tableName: 'orders', columns: [
    { columnName: 'id', dataType: 'uuid', nullable: false, defaultExpression: 'gen_random_uuid()', constraints: { primaryKey: true } },
    { columnName: 'total', dataType: 'numeric', nullable: false },
  ] }]);
  expect(harness.unmatched).toEqual([]);
  await assertRuntimeHealth(parity);
});
