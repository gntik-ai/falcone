import test from 'node:test';
import { main } from '../../../scripts/alpha-proof.mjs';

test('in-cluster Python functions alpha records proof only after every step passes', {
  skip: process.env.ALPHA_PROOF_SETTINGS_FILE ? false : 'Staging Job settings not configured; no alpha proof was recorded',
  timeout: 3600000,
}, async () => { await main(['run', 'python-functions']); });

test('in-cluster flows alpha', {
  skip: process.env.ALPHA_PROOF_SETTINGS_FILE ? false : 'Staging Job settings not configured; no alpha proof was recorded',
  timeout: 600000,
}, async () => { await main(['run', 'flows']); });
