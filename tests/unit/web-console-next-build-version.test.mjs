import test from 'node:test';
import { assertProductionBuildVersion } from '../support/web-console-next-build-version.mjs';

test('next production build validates and injects version metadata with full SHA', async t => {
  await assertProductionBuildVersion(t, "1.2.3", "0123456789abcdef0123456789abcdef01234567", "1.2.3", "0123456789abcdef0123456789abcdef01234567");
});
