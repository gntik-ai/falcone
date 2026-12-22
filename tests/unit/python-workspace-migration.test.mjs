import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPythonSource, installationPreflight } from '../../scripts/lib/migrate-python-workspace.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

const env = { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true' };
const clock = () => new Date('2027-01-08T00:00:00Z');
test('January migration consumes the immutable owner preflight without claiming qualification', () => {
  const result = installationPreflight(env, readPythonOwnerImport(), clock);
  assert.equal(result.alphaEligible, true);
  assert.equal(result.alphaReady, false);
  assert.deepEqual(result.diagnostics, ['COMPONENT_BYTES_MISSING']);
});
for (const [source, codes] of [
  ['import json\ndef handle(p): return json.loads(p["value"])', []],
  ['# import socket\ns = "import subprocess"\ndef handle(p): return p', []],
  ['import socket', ['WASM-UNSUPPORTED-API']],
  ['from socket import socket as s', ['WASM-UNSUPPORTED-API']],
  ['import subprocess as s', ['WASM-PROCESS-SPAWN']],
  ['import ctypes', ['WASM-NATIVE-LIBRARY']],
  ['import math', ['WASM-NATIVE-LIBRARY']],
  ['import requests', ['WASM-PACKAGE-NOT-IN-CATALOGUE']],
  ['from . import helper', ['WASM-PACKAGE-NOT-IN-CATALOGUE']],
  ['x = __import__("socket")', ['WASM-UNSUPPORTED-API']],
  ['from json import __builtins__ as b', ['WASM-UNSUPPORTED-API']],
  ['x = __builtins__["__import__"]("socket")', ['WASM-UNSUPPORTED-API']],
  ['def invalid(', ['WASM-UNSUPPORTED-API']],
]) test(`Python precheck reports stable codes for ${JSON.stringify(source)}`, () => {
  assert.deepEqual(checkPythonSource(source), codes);
});

test('operator command refuses production before credentials or services are required', async () => {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, ['scripts/migrate-python-workspace.mjs', '--tenant', 'tenant', '--workspace', 'workspace', '--idle-workspace'], {
    encoding: 'utf8', env: { ...process.env, FUNCTIONS_INSTALLATION_SCOPE: 'production', FUNCTIONS_NATIVE_ALPHA: 'true',
      FUNCTIONS_MIGRATION_OPERATOR_TOKEN: 'test-only-sensitive-value' },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).diagnostics, ['INSTALLATION_SCOPE_REJECTED']);
  assert.equal((result.stdout + result.stderr).includes('test-only-sensitive-value'), false);
});

test('operator command accepts workload verification JSON without reporting the input', async () => {
  const { spawnSync } = await import('node:child_process');
  const input = { items: [{ name: 'verification-input-only', qty: 2 }] };
  const result = spawnSync(process.execPath, ['scripts/migrate-python-workspace.mjs', '--tenant', 'tenant',
    '--workspace', 'workspace', '--idle-workspace', '--verification-input', JSON.stringify(input)], {
    encoding: 'utf8', env: { ...process.env, FUNCTIONS_INSTALLATION_SCOPE: 'production', FUNCTIONS_NATIVE_ALPHA: 'true' },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).diagnostics, ['INSTALLATION_SCOPE_REJECTED']);
  assert.equal((result.stdout + result.stderr).includes('verification-input-only'), false);
});
