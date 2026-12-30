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
  ...['sub-flow', 'map'].map(type => [type, d => { d.nodes[1].type = type; }]),
  ['v1.1 map', d => { d.apiVersion = 'v1.1'; d.nodes[1].type = 'map'; }],
  ['other task', d => { d.nodes[1].taskType = 'shell.exec'; }],
  ['retry', d => { d.nodes[1].retry = { maxAttempts: 2 }; }],
  ['timeout', d => { d.nodes[1].timeout = '1s'; }],
  ['unreachable node', d => { d.nodes.push(task('unreachable')); }],
  ['duplicate ID', d => { d.nodes.push(task('a')); }],
  ['missing reference', d => { d.nodes[0].steps.push('missing'); }],
  ['cycle', d => { d.nodes[0].steps.push('root'); }],
];
for (const [name, mutate] of unsupported) test(`Native publication refuses ${name} with 422 and publishes nothing`, async t => {
  const d = definition(); mutate(d);
  let refusal;
  try { translateNativeDefinition(body(d)); } catch (error) { refusal = error; }
  assert.equal(refusal?.statusCode, 422);
  assert.equal(refusal.code, 'NATIVE_DEFINITION_REJECTED');
  const namedNode = ({ 'unreachable node': 'unreachable', 'missing reference': 'missing', cycle: 'root' })[name] ?? 'a';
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

const legacyHash = d => compileDefinition(scope, translateNativeDefinition(body(d))).compiledPlanHash;
const refusalOf = d => { try { translateNativeDefinition(body(d)); } catch (error) { return error; } };

test('Old-form definitions keep the old form and the same compiledPlanHash', () => {
  const t = translateNativeDefinition(body(definition()));
  assert.ok(t.definition.sequence && !t.definition.graph);
  assert.equal(JSON.stringify(t), '{"flowRef":"flow","definitionVersion":"12","definition":{"apiVersion":"v1.0","sequence":[{"id":"b","type":"functions.invoke","target":"json-transform","input":{"kind":"literal","value":{"value":"b"}}},{"id":"a","type":"functions.invoke","target":"json-transform","input":{"kind":"literal","value":{"value":"a"}}}]}}');
  // Hash computed with the translation as it was before graph support.
  assert.equal(legacyHash(definition()), 'sha256:73ef92a675da5f06894bc39f66e2ca61d90f6626ca0523be6f9e31de7348c2f3');
});

const graphTask = (id, extra = {}) => ({ id, type: 'task', taskType: 'functions.invoke', input: { actionId: 'f', params: { v: '${input.x}' } }, ...extra });
test('Graph form passes task, sequence, branch, parallel and nested nodes through unchanged', () => {
  const nodes = [
    { id: 'seq', type: 'sequence', steps: ['pick', 'par'], next: 'last' },
    { id: 'pick', type: 'branch', arms: [{ when: 'input.x > 1', next: 'a' }], default: 'b' },
    graphTask('a'), graphTask('b'),
    { id: 'par', type: 'parallel', branches: ['p1', 'p2'] },
    graphTask('p1'), graphTask('p2'), graphTask('last', { taskType: 'http.request', input: { url: 'x' } }),
  ];
  const inputs = { x: { type: 'number', required: true } };
  const t = translateNativeDefinition(body({ apiVersion: 'v1.0', name: 'n', inputs, nodes }));
  assert.deepEqual(t, { flowRef: 'flow', definitionVersion: '12', definition: { apiVersion: 'v1.0', graph: { inputs, nodes } } });
});

for (const [name, mutate, node] of [
  ['unknown task type', d => { d.nodes[0].taskType = 'shell.exec'; }, 'a'],
  ['unknown node kind', d => { d.nodes[0].type = 'loop'; }, 'a'],
  ['unknown field', d => { d.nodes[0].retry = 1; }, 'a'],
]) test(`Graph form refuses ${name} naming the node`, () => {
  const d = { apiVersion: 'v1.0', nodes: [graphTask('a', { next: 'b' }), graphTask('b')] }; mutate(d);
  const error = refusalOf(d);
  assert.equal(error.code, 'NATIVE_DEFINITION_REJECTED');
  assert.equal(error.message, `Unsupported node: ${node}`);
});

test('Engine refusal is passed on with node id and reason', async t => {
  const h = await harness(t);
  h.reply(422, { reason: 'unsupported_node', node: 'a' });
  await assert.rejects(h.native.acceptDefinition(identity, body({ apiVersion: 'v1.0', nodes: [graphTask('a')] })), { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: a (unsupported_node)' });
});

const retryPolicy = { maxAttempts: 3, initialInterval: 'PT1S', backoffCoefficient: 2, maximumInterval: 'PT5S', timeouts: { startToClose: 'PT10S', scheduleToClose: 'PT30S', heartbeat: 'PT2S' } };
const wait = (id, extra = {}) => ({ id, type: 'wait', name: 'Pause', description: 'Wait before proceeding', duration: 'PT1S', ...extra });
for (const [name, nodes] of [
  ['wait next reachability', [wait('pause', { next: 'task' }), graphTask('task')]],
  ['retry policy and timeouts', [graphTask('task', { retryPolicy })]],
  ['parallel waits and retries', [{ id: 'root', type: 'parallel', branches: ['pause', 'task'] }, wait('pause'), graphTask('task', { retryPolicy })]],
  ['branch waits and retries', [{ id: 'root', type: 'branch', arms: [{ when: 'input.x', next: 'pause' }], default: 'task' }, wait('pause'), graphTask('task', { retryPolicy })]],
]) test(`Graph passes ${name} through unchanged`, () => {
  const result = translateNativeDefinition(body({ apiVersion: 'v1.0', nodes }));
  assert.equal(JSON.stringify(result.definition), JSON.stringify({ apiVersion: 'v1.0', graph: { nodes } }));
});
for (const node of [wait('pause', { unknown: true }), graphTask('task', { retryPolicy, unknown: true })]) {
  test(`Unknown field on ${node.type} is refused by node id`, () => {
    assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [node] })),
      { code: 'NATIVE_DEFINITION_REJECTED', message: `Unsupported node: ${node.id}` });
  });
}
test('Engine validates wait durations and retry policy values and returns its reason', async t => {
  const h = await harness(t);
  for (const node of [wait('pause', { duration: 'invalid' }), graphTask('task', { retryPolicy: { maxAttempts: -1 } })]) {
    h.reply(422, { reason: 'invalid_value', node: node.id });
    await assert.rejects(h.native.acceptDefinition(identity, body({ apiVersion: 'v1.0', nodes: [node] })),
      { code: 'NATIVE_DEFINITION_REJECTED', message: `Unsupported node: ${node.id} (invalid_value)` });
  }
});

test('Wait next must reference an existing reachable node', () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [wait('pause', { next: 'missing' })] })),
    { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: missing' });
});

test('Platform-event literal functions use graph form while manual literal flows retain sequence form', () => {
  const d = definition();
  const event = translateNativeDefinition(body({ ...d, triggers: [{ kind: 'platform-event', topic: 'orders' }] }));
  assert.deepEqual(event.definition, { apiVersion: 'v1.0', graph: { nodes: d.nodes } });
  assert.ok(translateNativeDefinition(body(d)).definition.sequence);
  assert.throws(() => translateNativeDefinition(body({ ...d, apiVersion: 'v2', triggers: [{ kind: 'platform-event', topic: 'orders' }] })), { code: 'NATIVE_DEFINITION_REJECTED' });
});
