// Issue #2344: a test file that never ends must not freeze scripts/run-root-tests.mjs.
//
// The runner has no way to set a limit yet, and a test cannot wait for a limit of
// several minutes. This test therefore expects the per-file limit to be
// overridable, in milliseconds, through TEST_FILE_TIMEOUT_MS. A fix that names
// the override differently has to change FILE_LIMIT_ENV below.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const FILE_LIMIT_ENV = 'TEST_FILE_TIMEOUT_MS';
const FILE_LIMIT_MS = 5_000;
// How long this test waits for the runner before it calls the run frozen.
const RUNNER_DEADLINE_MS = 30_000;
// The fixture ends by itself eventually, so that no process can be left behind.
const FIXTURE_LIFETIME_MS = 60_000;

const runner = fileURLToPath(new URL('../../scripts/run-root-tests.mjs', import.meta.url));
const frozenFixture = 'tests/unit/frozen-after-passing.test.mjs';

function runUnitSuite(cwd) {
  const env = { ...process.env, [FILE_LIMIT_ENV]: String(FILE_LIMIT_MS) };
  delete env.NODE_TEST_CONTEXT;
  // A process group of its own lets the test stop the runner and its test files.
  const child = spawn(process.execPath, [runner, 'unit'], { cwd, env, detached: true });
  const killGroup = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };

  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  return new Promise((resolve, reject) => {
    let frozen = false;
    const deadline = setTimeout(() => {
      frozen = true;
      killGroup();
    }, RUNNER_DEADLINE_MS);
    child.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on('close', (status, signal) => {
      clearTimeout(deadline);
      killGroup();
      resolve({ status, signal, frozen, output });
    });
  });
}

test('the root test runner fails and names a test file that does not finish', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'run-root-tests-frozen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'tests/unit'), { recursive: true });
  // The unit suite refuses to run without this file.
  await writeFile(
    path.join(root, 'tests/unit/workflow-backend.test.mjs'),
    "import test from 'node:test';\ntest('required suite stand-in', () => {});\n"
  );
  await writeFile(
    path.join(root, frozenFixture),
    [
      "import test from 'node:test';",
      "test('passes and then keeps the process alive', () => {});",
      `setTimeout(() => process.exit(0), ${FIXTURE_LIFETIME_MS});`,
      ''
    ].join('\n')
  );

  const run = await runUnitSuite(root);

  assert.equal(
    run.frozen,
    false,
    `the runner never returned: still running after ${RUNNER_DEADLINE_MS} ms with a ${FILE_LIMIT_MS} ms ` +
      `limit for one file (${FILE_LIMIT_ENV}) and ${frozenFixture} kept alive.\nOutput so far:\n${run.output}`
  );
  assert.equal(run.signal, null, `the runner was ended by a signal.\n${run.output}`);
  assert.notEqual(run.status, 0, `a frozen test file must not turn into a pass.\n${run.output}`);
  assert.ok(run.output.includes(frozenFixture), `the output must name ${frozenFixture}.\n${run.output}`);
});
