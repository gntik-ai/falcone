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
      ['test:adapters', 'tests/adapters/serverless-mcp-inventory/mcp-inventory.test.mjs', 'MCP_INVENTORY_PROBE'],
      ['test:adapters', 'tests/adapters/serverless-contract-inventory.test.mjs', 'INVENTORY_PREFLIGHT_PROBE'],
      ['test:adapters', 'apps/control-plane/test/adapters/revision-route-store.test.mjs', 'REVISION_STORAGE_PROBE'],
      ['test:contracts', 'docs/contracts/serverless/discovery/nested/x.contract.test.mjs', 'SERVERLESS_CONTRACT_PROBE'],
      ['test:contracts', 'docs/contracts/serverless/contract-inventory/published.contract.test.mjs', 'PUBLISHED_INVENTORY_PROBE'],
      ['test:contracts', 'tests/contracts/workflow-engine-run-import.contract.test.mjs', 'WORKFLOW_IMPORT_PROBE'],
      ['test:contracts', 'tests/contracts/workflow-backend.contract.test.mjs', 'WORKFLOW_BACKEND_CONTRACT_PROBE'],
      ['test:unit', 'tests/unit/workflow-backend.test.mjs', 'WORKFLOW_BACKEND_UNIT_PROBE'],
      ['test:unit', 'apps/control-plane/test/discovery/nested/x.test.mjs', 'CONTROL_PLANE_UNIT_PROBE'],
      ['test:unit', 'tests/unit/activation-acceptance-postgres.test.mjs', 'ACTIVATION_POSTGRES_PROBE']
    ];
    for (const [, path, marker] of probes) {
      put(path, `import test from 'node:test';\ntest('${marker}', () => { console.log('${marker}'); });\n`);
    }

    const missing = [];
    const results = new Map();
    for (const [command, path, marker] of probes) {
      const result = results.get(command) ?? spawnSync('pnpm', ['run', command], {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, NODE_TEST_CONTEXT: '' }
      });
      results.set(command, result);
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${command} fixture runner failed:\n${result.stdout}\n${result.stderr}`);
      if (!result.stdout.includes(marker)) missing.push(`${command} did not run ${path}`);
    }
    assert.deepEqual(missing, [], 'Root test commands must discover nested serverless tests and activation PostgreSQL regressions');

    for (const [suite, path, marker] of [
      ['unit', 'tests/unit/workflow-backend.test.mjs', 'WORKFLOW_BACKEND_UNIT_NEGATIVE'],
      ['contracts', 'tests/contracts/workflow-backend.contract.test.mjs', 'WORKFLOW_BACKEND_CONTRACT_NEGATIVE'],
    ]) {
      const target = join(fixture, path);
      const original = readFileSync(target, 'utf8');
      writeFileSync(target, `throw new Error('${marker}');\n`);
      const failed = spawnSync('pnpm', ['run', `test:${suite}`], {
        cwd: fixture, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' }
      });
      assert.ifError(failed.error);
      assert.notEqual(failed.status, 0);
      assert.match(failed.stdout + failed.stderr, new RegExp(marker));
      writeFileSync(target, original);
    }

    const workflowPath = join(fixture, 'tests/contracts/workflow-engine-run-import.contract.test.mjs');
    const workflowProbe = readFileSync(workflowPath, 'utf8');
    writeFileSync(workflowPath, "throw new Error('WORKFLOW_IMPORT_NEGATIVE_CONTROL');\n");
    const negative = spawnSync(process.execPath, ['scripts/run-root-tests.mjs', 'contracts'], {
      cwd: fixture, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' }
    });
    assert.ifError(negative.error);
    assert.notEqual(negative.status, 0);
    assert.match(negative.stdout + negative.stderr, /WORKFLOW_IMPORT_NEGATIVE_CONTROL/);
    rmSync(workflowPath);
    const absentWorkflow = spawnSync(process.execPath, ['scripts/run-root-tests.mjs', 'contracts'], {
      cwd: fixture, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' }
    });
    assert.ifError(absentWorkflow.error);
    assert.notEqual(absentWorkflow.status, 0);
    assert.match(absentWorkflow.stderr, /Required contract suite was not discovered:.*workflow-engine-run-import/);
    writeFileSync(workflowPath, workflowProbe);

    rmSync(join(fixture, 'docs/contracts/serverless/host-secret-grant-api/host-secret-grant-api.contract.test.mjs'));
    const absent = spawnSync(process.execPath, ['scripts/run-root-tests.mjs', 'contracts'], {
      cwd: fixture, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' }
    });
    assert.ifError(absent.error);
    assert.notEqual(absent.status, 0);
    assert.match(absent.stderr, /Required contract suite was not discovered:.*host-secret-grant-api/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});


test('the existing required PostgreSQL entry point discovers activation storage regressions', () => {
  const entry = readFileSync(join(root, 'tests/integration/http-idempotency-postgres.test.mjs'), 'utf8');
  assert.match(entry, /import ['"]\.\.\/unit\/activation-acceptance-postgres\.test\.mjs['"]/,
    'The required PostgreSQL CI job must execute the activation schema tests');
});
