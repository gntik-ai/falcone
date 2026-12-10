import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the root pnpm audit configuration does not exempt the picomatch advisory', () => {
  const manifestPath = new URL('../../package.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const ignoredAdvisories = manifest.pnpm?.auditConfig?.ignoreGhsas ?? [];

  assert.ok(
    !ignoredAdvisories.includes('GHSA-fc5q-39xc-vjpf'),
    'Root package.json still lists the picomatch advisory GHSA-fc5q-39xc-vjpf in pnpm.auditConfig.ignoreGhsas',
  );
});
