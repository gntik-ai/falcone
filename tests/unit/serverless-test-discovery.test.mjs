import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { globSync } from 'glob';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('root test commands discover nested serverless contracts and control-plane unit tests', () => {
  const fixture = mkdtempSync(join(root, '.serverless-discovery-'));
  const put = (path, source) => {
    const destination = join(fixture, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, source);
  };

  try {
    put('package.json', readFileSync(join(root, 'package.json'), 'utf8'));
    cpSync(join(root, 'scripts'), join(fixture, 'scripts'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');

    // Preserve existing discovery targets without running unrelated application tests.
    for (const path of globSync([
      'tests/**/*.test.mjs',
      'apps/control-plane/test/**/*.test.mjs',
      'apps/control-plane-executor/src/**/*.test.mjs',
      'docs/contracts/serverless/**/*.test.mjs'
    ], { cwd: root })) {
      put(path, "import test from 'node:test';\ntest('baseline discovery fixture', () => {});\n");
    }

    const probes = [
      ['test:contracts', 'docs/contracts/serverless/discovery/nested/x.contract.test.mjs', 'SERVERLESS_CONTRACT_PROBE'],
      ['test:unit', 'apps/control-plane/test/discovery/nested/x.test.mjs', 'CONTROL_PLANE_UNIT_PROBE']
    ];
    for (const [, path, marker] of probes) {
      put(path, `import test from 'node:test';\ntest('${marker}', () => { console.log('${marker}'); });\n`);
    }

    const missing = [];
    for (const [command, path, marker] of probes) {
      const result = spawnSync('pnpm', ['run', command], {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, NODE_TEST_CONTEXT: '' }
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${command} fixture runner failed:\n${result.stdout}\n${result.stderr}`);
      if (!result.stdout.includes(marker)) missing.push(`${command} did not run ${path}`);
    }
    assert.deepEqual(missing, [], 'Root test commands must discover both nested serverless test locations');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
