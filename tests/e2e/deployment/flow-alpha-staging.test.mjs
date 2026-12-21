import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runFlowStaging } from '../../support/flow-alpha-staging.mjs';

test('Flow alpha completes on staging with a function activation and Temporal control', {
  skip: process.env.FLOW_ALPHA_STAGING_CONFIG ? false : 'Staging credentials/configuration unavailable; no proof recorded',
  timeout: 600000,
}, async () => {
  await runFlowStaging(JSON.parse(await readFile(process.env.FLOW_ALPHA_STAGING_CONFIG, 'utf8')));
});
