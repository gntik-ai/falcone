import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { globSync } from 'glob';

test('native dispatch ships with offline contracts and synchronous admission wiring', () => {
  const dockerfile = readFileSync('apps/control-plane/Dockerfile', 'utf8');
  for (const source of ['apps/control-plane/serverless-native-dispatch.mjs', 'docs/contracts/worker-execution-api.manifest.json',
    'docs/contracts/worker-execution-api/', 'docs/contracts/worker-execution-api-dependencies/',
    'docs/contracts/platform-service-identity-v2.md', 'docs/contracts/serverless/dispatch-envelope/', 'docs/contracts/serverless/revision-record/',
    'apps/control-plane/synchronous-native-invoke.mjs', 'apps/control-plane/serverless/credentials/',
    'docs/contracts/serverless/capability-grants/', 'docs/contracts/serverless/execution-credential/']) {
    assert.ok(dockerfile.split('\n').some(line => line.startsWith('COPY ') && line.includes(source)), source);
  }
  for (const path of globSync('{apps,packages}/**/*.{mjs,js,ts}', { ignore: ['**/node_modules/**', '**/test/**', '**/tests/**', '**/dist/**'] })) {
    if (['apps/control-plane/serverless-native-dispatch.mjs', 'apps/control-plane/synchronous-native-invoke.mjs',
      'apps/control-plane/serverless/credentials/native-attempt.mjs'].includes(path)) continue;
    assert.doesNotMatch(readFileSync(path, 'utf8'), /(?:from\s*|import\s*\()['"][^'"]*serverless-native-dispatch/);
  }
  assert.match(readFileSync('apps/control-plane/fn-handlers.mjs', 'utf8'), /from '.\/synchronous-native-invoke\.mjs'/);
  assert.match(dockerfile, /RUN node -e "import\('\.\/synchronous-native-invoke\.mjs'\)/);
});
