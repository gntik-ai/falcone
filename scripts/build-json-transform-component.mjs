import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareComponent, sha256, validateComponentWit } from './lib/python-alpha-component.mjs';
import { readPythonOwnerImport } from '../apps/control-plane/python-wasm-preflight.mjs';

const output = resolve(process.argv[2] ?? 'python-component-build');
const { record } = prepareComponent(output);
const { allowance } = readPythonOwnerImport();
assert.equal(record.compiler.version, allowance.componentizePy);
assert.equal(record.compiler.image, allowance.compiler.image);
assert.equal(record.compiler.recipeCommit, allowance.compiler.recipeCommit);
assert.equal(record.compiler.cpython, allowance.cpython);
assert.equal(record.compiler.requirementsDigest, allowance.compiler.requirementsDigest);
const run = (command, args) => {
  if (command === 'componentize-py' || command === 'compiler-lock') {
    args = ['run', '--rm', '--platform=linux/amd64', '--network=none', '--read-only',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--tmpfs', '/tmp',
      '--user', `${process.getuid()}:${process.getgid()}`, '--mount', `type=bind,src=${output},dst=/work`,
      '--workdir', '/work', '--entrypoint', command === 'compiler-lock' ? 'cat' : 'componentize-py',
      record.compiler.image, ...args];
    command = 'docker';
  }
  const result = spawnSync(command, args, { cwd: output, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
  return result.stdout;
};
assert.equal(run('componentize-py', ['--version']).trim(), `componentize-py ${record.compiler.version}`);
assert.equal(run('wac', ['--version']).trim(), `wac-cli ${record.tools.wac}`);
assert.match(run('wasm-tools', ['--version']), new RegExp(`^wasm-tools ${record.tools.wasmTools.replaceAll('.', '\\.')}\\b`));
assert.equal(sha256(run('compiler-lock', ['/opt/compiler/requirements.lock'])), record.compiler.requirementsDigest);
run('componentize-py', ['-d', 'host.wit', '-w', 'function', 'bindings', '.']);
run('componentize-py', ['-d', 'host.wit', '-w', 'function', 'componentize', '--stub-wasi', '-p', '.', 'app', '-o', 'inner.wasm']);
run('wac', ['compose', 'sample.wac', '--dep', 'falcone:python-sample=inner.wasm', '-o', 'component.wasm']);
run('wasm-tools', ['validate', 'component.wasm']);
const wit = run('wasm-tools', ['component', 'wit', 'component.wasm']);
validateComponentWit(wit, allowance);
writeFileSync(join(output, 'component.wit'), wit);
const bytes = readFileSync(join(output, 'component.wasm'));
assert.deepEqual([...bytes.subarray(0, 8)], [0, 97, 115, 109, 13, 0, 1, 0]);
const evidence = { ...record, status: 'validated-unpublished', artifactId: sha256(bytes), componentSize: bytes.length,
  ci: { commit: process.env.GITHUB_SHA ?? null,
    url: process.env.GITHUB_RUN_ID ? `https://github.com/gntik-ai/falcone/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? null }, validation: 'passed' };
writeFileSync(join(output, 'component-record.json'), JSON.stringify(evidence, null, 2) + '\n');
console.log(`Validated ${bytes.length} component bytes: ${evidence.artifactId}`);
