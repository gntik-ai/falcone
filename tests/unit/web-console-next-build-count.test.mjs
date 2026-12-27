import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('version coverage requests only one console production build', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'console-build-count-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const trace = join(directory, 'builds.jsonl');
  const target = new URL('./web-console-next-build-version.test.mjs', import.meta.url).href;

  // Run the real version test, substituting only its expensive production builds.
  // The fixture supplies the artifacts that its existing assertions inspect.
  const bootstrap = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    const originalSpawn = childProcess.spawn;
    const buildFixture = ${JSON.stringify(`
      const { mkdirSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const outDir = process.argv[1];
      const version = /^\\d+\\.\\d+\\.\\d+$/.test(process.env.VITE_APP_VERSION)
        ? process.env.VITE_APP_VERSION : 'dev';
      const sha = /^[a-f0-9]{7,40}$/.test(process.env.VITE_APP_COMMIT_SHA)
        ? process.env.VITE_APP_COMMIT_SHA : '';
      mkdirSync(join(outDir, 'assets'), { recursive: true });
      writeFileSync(join(outDir, 'index.html'),
        '<meta name="version" content="' + version + '"/><script src="/next/assets/shell.js"></script>');
      writeFileSync(join(outDir, 'assets/shell.js'), JSON.stringify(version) + ';' + JSON.stringify(sha));
    `)};
    childProcess.spawn = function(command, args, options) {
      if (args?.includes('build') && args.some(arg => /vite(?:\\.js)?$/.test(arg))) {
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
          version: options.env.VITE_APP_VERSION,
          sha: options.env.VITE_APP_COMMIT_SHA
        }) + '\\n');
        const outDir = args[args.indexOf('--outDir') + 1];
        return originalSpawn(process.execPath, ['-e', buildFixture, outDir], options);
      }
      return originalSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(target)});
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
    env,
    encoding: 'utf8',
    timeout: 60_000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `Version checks must complete before counting builds:\n${result.stdout}\n${result.stderr}`);
  const builds = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(builds.length, 1,
    `Version coverage must use one production build; received ${builds.length}: ${JSON.stringify(builds)}. Check the short SHA and invalid values through Vite configuration and the HTML plugin without building.`);
});
