import test from 'node:test';
import { assertProductionBuildVersion } from '../support/web-console-next-build-version.mjs';

test('next production build validates and injects version metadata with short SHA', async t => {
  await assertProductionBuildVersion(t, "4.5.6", "abcdef0", "4.5.6", "abcdef0");
});
