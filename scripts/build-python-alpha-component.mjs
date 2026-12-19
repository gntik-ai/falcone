// Operator-only build. Never invoked by deploy; never installs or builds a toolchain.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readPythonOwnerImport } from '../apps/control-plane/python-wasm-preflight.mjs';

const [sourcePath, adapterPath, outputPath, originalEntryPoint = 'handle'] = process.argv.slice(2);
if (!sourcePath || !adapterPath || !outputPath || !/^[A-Za-z_]\w*$/.test(originalEntryPoint)) {
  throw new Error('Usage: node scripts/build-python-alpha-component.mjs SOURCE.py APPROVED_ADAPTER_DIR OUTPUT_DIR [ORIGINAL_ENTRY_POINT]');
}
const { allowance, matrix, provenance } = readPythonOwnerImport();
const adapter = resolve(adapterPath);
const output = resolve(outputPath);
for (const name of ['app.py', 'wit', 'component.wac']) {
  if (!existsSync(join(adapter, name))) throw new Error(`Approved owner adapter is missing ${name}`);
}
mkdirSync(output, { recursive: true });
if (existsSync(join(output, 'source.py')) || existsSync(join(output, 'component.wasm'))) throw new Error('Output directory must not contain a previous build');
const source = readFileSync(sourcePath);
copyFileSync(sourcePath, join(output, 'source.py'));
// The owner adapter binds source.handle(params) to the typed host handler and composes
// a handler-only export. Its WAC file refers to /output/guest.wasm and owner dependencies.
const result = spawnSync('docker', ['run', '--rm', '--pull=never', '--network=none', '--platform=linux/amd64',
  '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--tmpfs', '/tmp',
  '--mount', `type=bind,src=${adapter},dst=/adapter,readonly`,
  '--mount', `type=bind,src=${output},dst=/output`,
  '--workdir', '/output', '--entrypoint', '/bin/sh', allowance.compiler.image, '-ec',
  'componentize-py -d /adapter/wit -w function componentize --stub-wasi -p /adapter -p /output app -o /output/guest.wasm\nwac compose /adapter/component.wac -o /output/component.wasm'],
{ stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Trusted compiler exited ${result.status}`);
const bytes = readFileSync(join(output, 'component.wasm'));
const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const build = { profile: matrix.profiles.python.id, compilerImage: allowance.compiler.image,
  componentizePy: allowance.componentizePy, cpython: allowance.cpython,
  wasmtimeVersion: matrix.profiles.python.wasmtimeVersion, entryPoint: allowance.entryPoint,
  wrapper: { originalEntryPoint, digest: digest(readFileSync(join(adapter, 'app.py'))) },
  adapterDigest: digest(readFileSync(join(adapter, 'component.wac'))),
  ownerCommit: provenance.commit, recipeCommit: allowance.compiler.recipeCommit };
writeFileSync(join(output, 'build-evidence.json'), JSON.stringify({ build, artifactDigest: digest(bytes),
  sourceDigest: digest(source), componentSize: bytes.length, allowance,
  importedDigests: provenance.files, productionQualified: false, securityQualified: false }, null, 2) + '\n');
console.log(`Built ${bytes.length} bytes; ${digest(bytes)}. Non-production compatibility only.`);
