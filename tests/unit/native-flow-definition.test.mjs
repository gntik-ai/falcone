import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { createNativeCohort } from '../../apps/control-plane-executor/src/runtime/flow-native-cohort.mjs';
import { harness, identity, flowId } from '../support/workflow-backend.mjs';

const require = createRequire(new URL('../../apps/workflow-worker/package.json', import.meta.url));
const { transpileModule, ModuleKind, ScriptTarget } = require('typescript');
const source = readFileSync(new URL('../fixtures/workflow-definitions/index.ts.txt', import.meta.url), 'utf8')
  .split('type Result =')[0].replace(/^import type pg.*\n/m, '').replace(/^import \{ transaction.*\n/m, '');
const { compileDefinition } = await import(`data:text/javascript;base64,${Buffer.from(transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText).toString('base64')}`);
const scope = { tenantId: 'tenant', workspaceId: 'workspace', actorSubject: 'operator' };
const task = id => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'json-transform', params: { value: id } } });
const definition = () => ({ apiVersion: 'v1.0', name: 'literal flow', nodes: [{ id: 'root', type: 'sequence', steps: ['b', 'a'] }, task('a'), task('b')] });
const body = d => ({ tenantId: 'tenant', workspaceId: 'workspace', flowId: 'flow', version: 12, definition: d });

test('Native translation preserves sequence order, IDs, targets, literals and string versions against the pinned engine compiler', () => {
  const translated = translateNativeDefinition(body(definition()));
  assert.deepEqual(translated, { flowRef: 'flow', definitionVersion: '12', definition: { apiVersion: 'v1.0', sequence: ['b', 'a'].map(id => ({
    id, type: 'functions.invoke', target: 'json-transform', input: { kind: 'literal', value: { value: id } },
  })) } });
  assert.match(compileDefinition(scope, translated).compiledPlanHash, /^sha256:[a-f0-9]{64}$/);
  for (const key of ['tenantId', 'workspaceId', 'flowId', 'version']) {
    assert.throws(() => compileDefinition(scope, { ...translated, [key]: body(definition())[key] }), /invalid_request/);
  }
});

const unsupported = [
  ...['parallel', 'wait', 'approval', 'branch', 'sub-flow', 'map'].map(type => [type, d => { d.nodes[1].type = type; }]),
  ['v1.1 map', d => { d.apiVersion = 'v1.1'; d.nodes[1].type = 'map'; }],
  ['other task', d => { d.nodes[1].taskType = 'http.request'; }],
  ['expression input', d => { d.nodes[1].input.params = { nested: ['${input.value}'] }; }],
  ['non-literal input', d => { d.nodes[1].input = { kind: 'previous_output' }; }],
  ['expression target', d => { d.nodes[1].input.actionId = '${input.target}'; }],
  ['retryPolicy', d => { d.nodes[1].retryPolicy = { maxAttempts: 2 }; }],
  ['retry', d => { d.nodes[1].retry = { maxAttempts: 2 }; }],
  ['timeout', d => { d.nodes[1].timeout = '1s'; }],
  ['next edge', d => { d.nodes[1].next = 'b'; }],
  ['unreachable node', d => { d.nodes.push(task('unreachable')); }],
  ['duplicate ID', d => { d.nodes.push(task('a')); }],
  ['missing reference', d => { d.nodes[0].steps.push('missing'); }],
  ['cycle', d => { d.nodes[0].steps.push('root'); }],
  ['duplicate execution', d => { d.nodes[0].steps.push('a'); }],
  ['top-level inputs', d => { d.inputs = { value: { type: 'string' } }; }],
];
for (const [name, mutate] of unsupported) test(`Native publication refuses ${name} with 422 and publishes nothing`, async t => {
  const d = definition(); mutate(d);
  let refusal;
  try { translateNativeDefinition(body(d)); } catch (error) { refusal = error; }
  assert.equal(refusal?.statusCode, 422);
  assert.equal(refusal.code, 'NATIVE_DEFINITION_REJECTED');
  const namedNode = ({ 'unreachable node': 'unreachable', 'missing reference': 'missing', cycle: 'root', 'duplicate execution': 'a', 'top-level inputs': 'root' })[name] ?? 'a';
  assert.equal(refusal.message, `Unsupported node: ${namedNode}`);
  let calls = 0;
  const cohort = createNativeCohort({ definitions: { getVersion: async () => ({ definition: d }) }, acceptDefinition: async () => { calls++; } });
  await assert.rejects(cohort.publish({ identity: { ...identity, platformCaller: true }, entries: [{ flowId, version: 1 }], reason: 'test', priorVersion: 0 }), { statusCode: 422 });
  assert.equal(calls, 0);
  assert.equal(await cohort.active(), undefined);
  const report = await cohort.publish({ identity: { ...identity, platformCaller: true }, entries: [{ flowId, version: 1 }], reason: 'test', priorVersion: 0, reportRefusals: true });
  assert.equal(report.report[0].result, 'refused');
  assert.equal(report.report[0].reason, refusal.message);
  assert.deepEqual(report.entries, []);
  const h = await harness(t);
  await assert.rejects(async () => h.native.acceptDefinition(identity, body(d)), { statusCode: 422 });
  assert.equal(h.calls.length, 0);
});

test('Native backend posts a definition accepted by the pinned engine compiler', async t => {
  const h = await harness(t);
  h.reply(201, { compiledPlanHash: `sha256:${'a'.repeat(64)}` });
  await h.native.acceptDefinition(identity, body({ apiVersion: 'v1.0', nodes: [task('invoke')] }));
  const publication = compileDefinition(scope, h.calls[0].body);
  assert.equal(publication.plan.nodes[0].target, 'json-transform');
});
