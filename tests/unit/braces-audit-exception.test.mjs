import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the root pnpm audit configuration does not exempt the braces advisory', () => {
  const manifestPath = new URL('../../package.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const ignoredAdvisories = manifest.pnpm?.auditConfig?.ignoreGhsas ?? [];

  assert.ok(
    !ignoredAdvisories.includes('GHSA-vfj7-8cjw-p6xm'),
    'Root package.json still lists the braces advisory GHSA-vfj7-8cjw-p6xm in pnpm.auditConfig.ignoreGhsas',
  );
});
