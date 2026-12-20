import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runStaging } from '../../support/python-alpha-staging.mjs';

test('Python alpha on falcone-staging preserves results and platform smoke journeys', {
  skip: process.env.PYTHON_ALPHA_STAGING_CONFIG ? false : 'Staging not configured: set PYTHON_ALPHA_STAGING_CONFIG; no alpha proof was recorded',
  timeout: 3600000,
}, async () => {
  const config = JSON.parse(await readFile(process.env.PYTHON_ALPHA_STAGING_CONFIG, 'utf8'));
  await runStaging(config);
});
