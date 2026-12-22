import test from 'node:test';
import assert from 'node:assert/strict';
import { migratePythonWorkspace, sourceDigest } from '../../scripts/lib/migrate-python-workspace.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

const owner = readPythonOwnerImport();
const env = { FUNCTIONS_KNATIVE_AVAILABLE: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'one,two,socket,missing,stale' };
const clock = () => new Date('2027-01-08T00:00:00Z');
const options = { tenantId: 'tenant', workspaceId: 'workspace', idle: true };
function fixture() {
  const functions = ['one', 'two', 'socket', 'missing', 'stale', 'javascript'].map(resource_id => ({ resource_id,
    runtime: resource_id === 'javascript' ? 'nodejs:22' : 'python:3.14',
    source_code: resource_id === 'socket' ? 'import socket\ndef handle(p): return p' : 'import json\ndef handle(p): return p' }));
  const selected = new Map(functions.map(fn => [fn.resource_id, { backend: 'knative', generation: 0 }]));
  const writes = []; const invocations = [];
  const adapters = {
    list: async scope => { assert.deepEqual(scope, { tenantId: 'tenant', workspaceId: 'workspace' }); return functions; },
    selection: async (_, fn) => ({ ...selected.get(fn.resource_id) }),
    busy: async () => false,
    component: async (_, fn) => fn.resource_id === 'missing' ? null : ({
      sourceDigest: fn.resource_id === 'stale' ? sourceDigest('old source') : sourceDigest(fn.source_code),
      build: { compilerImage: owner.allowance.compiler.image, recipeCommit: owner.allowance.compiler.recipeCommit,
        ownerCommit: owner.provenance.commit, profile: owner.allowance.profile, componentizePy: owner.allowance.componentizePy,
        cpython: owner.allowance.cpython, wasmtimeVersion: owner.matrix.profiles.python.wasmtimeVersion, entryPoint: owner.allowance.entryPoint },
      allowance: { ...owner.allowance, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files },
    }),
    ready: async () => true,
    select: async (_, fn, before, backend) => {
      assert.deepEqual(before, selected.get(fn.resource_id));
      const after = { backend, generation: before.generation + 1 };
      writes.push(fn.resource_id); selected.set(fn.resource_id, after); return after;
    },
    invoke: async (_, fn, backend) => { invocations.push([fn.resource_id, backend]); return { activationId: `act_${fn.resource_id}`, ok: true }; },
  };
  return { adapters, selected, writes, invocations, functions };
}
const run = (f, overrides = {}, config = {}) => migratePythonWorkspace({ ...options, ...overrides }, f.adapters, { env, clock, ...config });
test('partial workspace move verifies public native invocations, reports refusals, reruns and moves back after withdrawal', async () => {
  const f = fixture();
  const report = await run(f);
  assert.deepEqual(f.writes, ['one', 'two']);
  assert.deepEqual(f.invocations, [['one', 'native'], ['two', 'native']]);
  assert.deepEqual(report.functions.slice(0, 2).map(row => [row.beforeBackend, row.afterBackend, row.generation, row.activationId, row.result]),
    [['knative', 'native', 1, 'act_one', 'verified'], ['knative', 'native', 1, 'act_two', 'verified']]);
  assert.deepEqual(report.functions.slice(2).map(row => row.diagnostics), [['WASM-UNSUPPORTED-API'], ['CURRENT_SOURCE_COMPONENT_MISSING'], ['STALE_SOURCE_DIGEST'], ['FUNCTION_NOT_PYTHON']]);
  assert.equal(report.scope, 'non-production'); assert.equal(report.securityQualified, false);
  assert.equal(report.compilerDigest, owner.allowance.compiler.image.split('@')[1]);
  const rerun = await run(f);
  assert.deepEqual(rerun.functions.slice(0, 2).map(row => row.result), ['unchanged', 'unchanged']);
  assert.equal(f.writes.length, 2); assert.equal(f.invocations.length, 2);
  const withdrawn = structuredClone(owner); delete withdrawn.matrix.profiles.python.evidence.januaryAlphaAllowance; withdrawn.allowance = null;
  const back = await run(f, { mode: 'move-back' }, { env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: '' }, loadOwner: () => withdrawn,
    clock: () => new Date('2028-01-01') });
  assert.deepEqual(back.functions.slice(0, 2).map(row => [row.afterBackend, row.generation, row.result]), [['knative', 2, 'verified'], ['knative', 2, 'verified']]);
});
test('dry run performs checks without selection or invocation', async () => {
  const f = fixture(); const report = await run(f, { dryRun: true });
  assert.deepEqual(report.functions.slice(0, 2).map(row => row.result), ['planned', 'planned']);
  assert.equal(f.writes.length, 0); assert.equal(f.invocations.length, 0);
});
for (const overrides of [
  { FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { FUNCTIONS_INSTALLATION_SCOPE: '' }, { FUNCTIONS_NATIVE_ALPHA: 'false' },
]) test(`installation gate refuses before adapter access: ${JSON.stringify(overrides)}`, async () => {
  const report = await migratePythonWorkspace(options, {}, { env: { ...env, ...overrides }, clock });
  assert.equal(report.diagnostics.length, 1); assert.equal(report.functions.length, 0);
});
for (const field of ['allowance', 'compiler']) test(`missing ${field} evidence leaves all selections unchanged`, async () => {
  const f = fixture(); const changed = structuredClone(owner);
  if (field === 'allowance') { delete changed.matrix.profiles.python.evidence.januaryAlphaAllowance; changed.allowance = null; }
  else delete changed.allowance.compiler.image;
  const report = await run(f, {}, { loadOwner: () => changed });
  assert.ok(report.diagnostics.length); assert.equal(f.writes.length, 0);
});
test('inconsistent component compiler evidence blocks the entire workspace before any mutation', async () => {
  const f = fixture(); const component = f.adapters.component;
  f.adapters.component = async (...args) => { const result = await component(...args); if (args[1].resource_id === 'two') result.build.compilerImage = 'untrusted'; return result; };
  const report = await run(f);
  assert.deepEqual(report.diagnostics, ['COMPONENT_BUILD_EVIDENCE_MISMATCH']);
  assert.equal(f.writes.length, 0);
});
test('busy, unready and unallowlisted functions remain on Knative', async () => {
  const f = fixture(); f.adapters.busy = async (_, fn) => fn.resource_id === 'one'; f.adapters.ready = async () => false;
  const report = await run(f, {}, { env: { ...env, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'one,two' } });
  assert.deepEqual(report.functions[0].diagnostics, ['FUNCTION_NOT_IDLE']);
  assert.deepEqual(report.functions[1].diagnostics, ['WORKER_NOT_READY']); assert.equal(f.writes.length, 0);
});
test('adapter failures cannot leak credentials or user function output into reports', async () => {
  const f = fixture(); f.adapters.invoke = async () => { throw new Error('test-only-sensitive-value'); };
  const report = await run(f);
  assert.equal(JSON.stringify(report).includes('test-only-sensitive-value'), false);
  assert.equal(report.functions[0].afterBackend, 'knative');
  assert.equal(report.functions[0].generation, 2);
  assert.equal(report.functions[0].result, 'invocation-failed');
  assert.deepEqual(report.functions[0].diagnostics, ['PUBLIC_INVOCATION_FAILED', 'RETURNED_TO_KNATIVE']);
});
test('idle confirmation and valid mode are mandatory even for rollback', async () => {
  assert.deepEqual((await run(fixture(), { idle: false })).diagnostics, ['IDLE_WORKSPACE_CONFIRMATION_REQUIRED']);
  assert.deepEqual((await run(fixture(), { mode: 'force' })).diagnostics, ['INVALID_ARGUMENTS']);
});

test('move and move-back pass the workload verification input', async () => {
  const f = fixture(); const input = { items: [{ name: 'a', qty: 2 }] }; const invoke = f.adapters.invoke;
  const backends = [];
  f.adapters.invoke = async (scope, fn, backend, received) => {
    assert.deepEqual(received, input); backends.push(backend);
    return invoke(scope, fn, backend);
  };
  await run(f, { verificationInput: input });
  await run(f, { mode: 'move-back', verificationInput: input });
  assert.deepEqual(backends, ['native', 'native', 'knative', 'knative']);
});
test('move-back without Knative verifies selection and never invokes', async () => {
  const f = fixture(); await run(f);
  f.adapters.invoke = async () => assert.fail('Knative invocation forbidden');
  const report = await run(f, { mode: 'move-back' }, { env: { ...env, FUNCTIONS_KNATIVE_AVAILABLE: 'false' } });
  assert.ok(report.functions.slice(0, 2).every(row => row.result === 'verified' && row.verification === 'selection-only' && row.activationId === null));
});

test('selection-only move-back fails if selection changed before verification', async () => {
  const f = fixture(); await run(f);
  const select = f.adapters.select;
  f.adapters.select = async (...args) => {
    const result = await select(...args);
    f.selected.set(args[1].resource_id, { backend: 'native', generation: result.generation + 1 });
    return result;
  };
  f.adapters.invoke = async () => assert.fail('Knative invocation forbidden');
  const report = await run(f, { mode: 'move-back' }, { env: { ...env, FUNCTIONS_KNATIVE_AVAILABLE: 'false' } });
  assert.ok(report.functions.slice(0, 2).every(row => row.result === 'failed'));
});
