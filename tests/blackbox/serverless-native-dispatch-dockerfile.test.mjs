import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { globSync } from 'glob';

test('native dispatch is shipped with offline contracts and has no production caller', () => {
  const dockerfile = readFileSync('apps/control-plane/Dockerfile', 'utf8');
  for (const source of ['apps/control-plane/serverless-native-dispatch.mjs', 'docs/contracts/worker-execution-api.manifest.json',
    'docs/contracts/worker-execution-api/', 'docs/contracts/worker-execution-api-dependencies/',
    'docs/contracts/platform-service-identity-v2.md', 'docs/contracts/serverless/dispatch-envelope/', 'docs/contracts/serverless/revision-record/']) {
    assert.ok(dockerfile.split('\n').some(line => line.startsWith('COPY ') && line.includes(source)), source);
  }
  for (const path of globSync('{apps,packages}/**/*.{mjs,js,ts}', { ignore: ['**/node_modules/**', '**/test/**', '**/tests/**', '**/dist/**'] })) {
    if (path.endsWith('/serverless-native-dispatch.mjs')) continue;
    assert.doesNotMatch(readFileSync(path, 'utf8'), /(?:from\s*|import\s*\()['"][^'"]*serverless-native-dispatch/);
  }
});
