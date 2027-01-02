import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { sourceBuildTesters, isSourceBuildTester, sourceBuildEnabled } from '../function-builds/mode.mjs';

test('source-build tester configuration accepts only a standalone wildcard or names', () => {
  for (const [value, expected] of [[undefined, false], ['', false], ['*', true], [' * ', true], ['anna', true], ['tom, anna', true], ['tom', false]]) {
    const env = { FUNCTIONS_SOURCE_BUILD_TESTERS: value };
    assert.equal(isSourceBuildTester({ username: 'anna' }, env), expected);
  }
  for (const value of ['*,anna', 'an*na', '*,', '**', ',*']) {
    assert.throws(() => sourceBuildTesters({ FUNCTIONS_SOURCE_BUILD_TESTERS: value }), /FUNCTIONS_SOURCE_BUILD_TESTERS/);
  }
});

test('wildcard cannot enable source builds outside the existing switches and scope', () => {
  const env = { FUNCTIONS_SOURCE_BUILD_TESTERS: '*', FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production' };
  assert.equal(sourceBuildEnabled(env), true);
  for (const [key, values] of Object.entries({ FUNCTIONS_SOURCE_BUILD: [undefined, '', 'off'], FUNCTIONS_NATIVE_ALPHA: [undefined, 'false'], FUNCTIONS_INSTALLATION_SCOPE: [undefined, 'production', 'unknown'] })) {
    for (const value of values) assert.equal(sourceBuildEnabled({ ...env, [key]: value }), false);
  }
});


test('invalid wildcard configuration stops control-plane startup even with source builds disabled', () => {
  for (const value of ['*,anna', 'an*na']) {
    const result = spawnSync(process.execPath, ['apps/control-plane/server.mjs'], {
      env: { ...process.env, FUNCTIONS_SOURCE_BUILD: 'off', FUNCTIONS_SOURCE_BUILD_TESTERS: value },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /FUNCTIONS_SOURCE_BUILD_TESTERS must be/);
    assert.doesNotMatch(result.stdout, /listening on/);
  }
});
