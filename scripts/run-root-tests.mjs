import { spawnSync } from 'node:child_process';
import { globSync } from 'glob';

const suites = {
  contracts: {
    patterns: ['tests/contracts/*.test.mjs', 'docs/contracts/serverless/**/*.contract.test.mjs'],
    required: ['docs/contracts/serverless/host-secret-grant-api/host-secret-grant-api.contract.test.mjs', 'docs/contracts/serverless/contract-inventory/published.contract.test.mjs', 'tests/contracts/workflow-engine-run-import.contract.test.mjs', 'tests/contracts/workflow-backend.contract.test.mjs']
  },
  unit: {
    patterns: [
      'tests/unit/*.test.mjs',
      'apps/control-plane/test/**/*.test.mjs',
      'apps/control-plane-executor/src/runtime/flow-audit-relay.test.mjs',
      'apps/control-plane-executor/src/runtime/flow-audit-schema.test.mjs'
    ],
    ignore: ['apps/control-plane/test/**/adapters/**'],
    required: ['tests/unit/workflow-backend.test.mjs']
  },
  adapters: {
    patterns: ['tests/adapters/**/*.test.mjs', 'apps/control-plane/test/adapters/**/*.test.mjs'],
    required: ['tests/adapters/serverless-contract-inventory.test.mjs', 'tests/adapters/serverless-mcp-inventory/mcp-inventory.test.mjs']
  }
};

// A test file still running after this long is ended and reported as failed.
const fileTimeoutMs = Number(process.env.TEST_FILE_TIMEOUT_MS || 5 * 60_000);
if (!Number.isInteger(fileTimeoutMs) || fileTimeoutMs <= 0) {
  throw new Error(`TEST_FILE_TIMEOUT_MS must be a positive number of milliseconds: ${process.env.TEST_FILE_TIMEOUT_MS}`);
}

const suite = suites[process.argv[2]];
if (!suite) throw new Error(`Unknown test suite: ${process.argv[2]}`);
const files = globSync(suite.patterns, { ignore: suite.ignore }).sort();
if (!files.length) throw new Error('No test files found');
for (const required of suite.required ?? []) {
  if (!files.includes(required)) throw new Error(`Required contract suite was not discovered: ${required}`);
}
const env = { ...process.env };
// This command starts a new test runner, including when invoked by another test.
delete env.NODE_TEST_CONTEXT;
env.TEST_FILE_TIMEOUT_MS = String(fileTimeoutMs);
const watchdog = new URL('./test-file-watchdog.mjs', import.meta.url).href;
const args = ['--import', watchdog, '--test', `--test-timeout=${fileTimeoutMs}`, ...files];
const result = spawnSync(process.execPath, args, { stdio: 'inherit', env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
