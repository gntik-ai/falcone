import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';

const reports = resolve(process.env.PARITY_REPORT_DIR ?? 'test-results/parity');
export default defineConfig({
  testDir: '.',
  testMatch: process.env.PARITY_NEGATIVE === 'true' ? 'negative.spec.mjs' : ['pages/*.spec.mjs', 'pages/*.spec.ts', 'endpoints.spec.mjs', 'harness.spec.mjs'],
  timeout: 60_000, expect: { timeout: 7_000 },
  fullyParallel: true,
  workers: 1, retries: 0, forbidOnly: true, updateSnapshots: 'none',
  outputDir: resolve(reports, 'traces'),
  snapshotPathTemplate: resolve(reports, 'snapshots/{testFilePath}/{testName}/{arg}{ext}'),
  reporter: [
    ['list'], ['html', { outputFolder: resolve(reports, 'html'), open: 'never' }],
    ['json', { outputFile: resolve(reports, 'results.json') }], ['./reporter.mjs'],
    ['blob', { outputDir: resolve(reports, 'blob') }],
  ],
  use: { browserName: 'chromium', headless: true, locale: 'es', viewport: { width: 1280, height: 900 }, colorScheme: 'dark', reducedMotion: 'reduce', serviceWorkers: 'block', trace: 'retain-on-failure' },
});
