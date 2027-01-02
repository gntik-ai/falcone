/**
 * Issue #2515: the control-plane image build stops at its route-catalog check.
 *
 * Runs the Dockerfile's own RUN step for scripts/check-control-plane-routes.mjs
 * against a temporary copy of the build context, laid out as the image sees it:
 * the source mounted without any node_modules (.dockerignore), and the runtime
 * dependencies in /app/node_modules, reachable as /node_modules. No container
 * engine or network is needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

async function routeCheckStep() {
  const dockerfile = (await readFile(join(root, 'apps/control-plane/Dockerfile'), 'utf8'))
    .replace(/^\s*#.*$/gm, '')
    .replace(/\\\n/g, ' ');
  const steps = [...dockerfile.matchAll(/^RUN\s+(.+)$/gm)]
    .map((match) => match[1])
    .filter((step) => step.includes('check-control-plane-routes.mjs'));
  assert.equal(steps.length, 1, 'the image build must keep exactly one route-catalog check step');
  const [, flags, command] = /^((?:--\S+\s+)*)(.+)$/.exec(steps[0]);
  const mount = /--mount=(\S*target=\/source\S*)/.exec(flags)?.[1];
  assert.ok(mount, 'the route-catalog check must mount the build context at /source');
  return { command, writable: mount.split(',').some((option) => option === 'rw' || option === 'readwrite') };
}

// The runtime dependencies that `npm install --omit=dev` puts in /app/node_modules.
async function installRuntimeDependencies(target) {
  const manifest = JSON.parse(await readFile(join(root, 'apps/control-plane/package.json'), 'utf8'));
  for (const name of Object.keys(manifest.dependencies)) {
    await mkdir(dirname(join(target, name)), { recursive: true });
    await symlink(await realpath(join(root, 'apps/control-plane/node_modules', name)), join(target, name));
  }
}

// A bind mount without `rw` is read-only.
async function setDirectoriesWritable(directory, writable) {
  if (writable) await chmod(directory, 0o755);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await setDirectoriesWritable(join(directory, entry.name), writable);
  }
  if (!writable) await chmod(directory, 0o555);
}

test('the control-plane image build passes its route-catalog check step (#2515)', async () => {
  const { command, writable } = await routeCheckStep();
  const image = await mkdtemp(join(tmpdir(), 'falcone-image-route-check-'));
  const source = join(image, 'source');
  try {
    const excluded = new Set(['.git', 'node_modules', 'dist', '.turbo', 'coverage', 'test-results', 'playwright-report']);
    await cp(root, source, { recursive: true, filter: (path) => path === root || !excluded.has(basename(path)) });
    await installRuntimeDependencies(join(image, 'app/node_modules'));
    await symlink(join(image, 'app/node_modules'), join(image, 'node_modules'));
    if (!writable) await setDirectoriesWritable(source, false);

    // The step's absolute image paths, relocated under the temporary folder.
    const relocated = command.replace(/(?<![\w./-])\/(source|app|node_modules)(?![\w-])/g, `${image}/$1`);
    const result = spawnSync('/bin/sh', ['-c', relocated], {
      cwd: join(image, 'app'),
      env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 120_000,
    });

    // The route check reports only an error code; import the CEL parser the same
    // way to name the missing file in the failure message.
    let cause = '';
    if (result.status !== 0) {
      const parser = join(source, 'packages/internal-contracts/src/cel-parser.mjs');
      cause = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(parser)})`], {
        cwd: image, env: {}, encoding: 'utf8', timeout: 30_000,
      }).stderr.split('\n').find((line) => line.includes('Cannot find')) ?? '';
    }
    assert.equal(
      result.status,
      0,
      `the image build stops at "RUN ... ${command}" (exit ${result.status}):\n${cause}\n${result.stdout}${result.stderr}`,
    );
    assert.match(result.stdout, /Control-plane route catalog, runtime handlers and invoke modes reconcile\./);
  } finally {
    await setDirectoriesWritable(source, true).catch(() => {});
    await rm(image, { recursive: true, force: true });
  }
});
