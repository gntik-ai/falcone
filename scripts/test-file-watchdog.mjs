// Preloaded by run-root-tests.mjs. At its limit the test runner reports a file as
// failed and sends it SIGTERM, which the file can ignore (a SIGTERM handler, or a
// thread that never yields). SIGKILL from a separate thread ends it in that case.
import { isMainThread, Worker } from 'node:worker_threads';

// Time left to the test runner to report the timeout before the process is killed.
const GRACE_MS = 5_000;

// Only test file processes have NODE_TEST_CONTEXT; the runner itself does not.
if (isMainThread && process.env.NODE_TEST_CONTEXT) {
  new Worker("setTimeout(() => process.kill(process.pid, 'SIGKILL'), require('node:worker_threads').workerData)", {
    eval: true,
    execArgv: [],
    workerData: Number(process.env.TEST_FILE_TIMEOUT_MS) + GRACE_MS
  }).unref();
}
