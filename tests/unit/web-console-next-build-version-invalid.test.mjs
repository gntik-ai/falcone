import test from 'node:test';
import { assertProductionBuildVersion } from '../support/web-console-next-build-version.mjs';

test('next production build validates and injects version metadata with invalid metadata', async t => {
  await assertProductionBuildVersion(t, "<invalid-version>", "not-a-sha", "dev", "");
});
