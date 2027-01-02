import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { translateNativeDefinition, assertNativeStepsAvailable } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';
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
  ...['sub-flow', 'map'].map(type => [`malformed ${type}`, d => { d.nodes[1].type = type; }]),
  ['malformed v1.1 map', d => { d.apiVersion = 'v1.1'; d.nodes[1].type = 'map'; }],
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
test('RC2 preserves ask, format and index expressions at the engine boundary', () => {
  const nodes = [
    graphTask('ask', { next: 'format' }),
    graphTask('format', { input: { actionId: 'f', params: { v: '${nodes.ask.output.text}' } }, next: 'index' }),
    graphTask('index', { input: { actionId: 'f', params: { v: '${nodes.format.output.text}' } }, next: 'check' }),
    { id: 'check', type: 'branch', arms: [{ when: 'nodes.index.output.text == "ask format index" // ask format index', next: 'done' }], default: 'done' },
    graphTask('done'),
  ];
  const original = structuredClone(nodes);
  assert.equal(validateFlowDefinition({ nodes }, { nativeFlow: true }).ok, true);
  const translated = translateNativeDefinition(body({ apiVersion: 'v1.0', name: 'RC2 names', nodes }));
  assert.deepEqual(translated.definition.graph.nodes, original);
  assert.deepEqual(nodes, original);
});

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
  assert.deepEqual(event.definition, { apiVersion: 'v1.0', graph: { inputs: { event: { type: 'object' } }, nodes: d.nodes } });
  assert.ok(translateNativeDefinition(body(d)).definition.sequence);
  assert.throws(() => translateNativeDefinition(body({ ...d, apiVersion: 'v2', triggers: [{ kind: 'platform-event', topic: 'orders' }] })), { code: 'NATIVE_DEFINITION_REJECTED' });
});

const pinnedChild = (extra = {}) => ({ id: 'child', type: 'sub-flow', flowId: 'invoice', flowVersion: '3', compiledPlanHash: `sha256:${'b'.repeat(64)}`, input: { order: '${input.order}' }, ...extra });
const loop = (extra = {}) => ({ id: 'orders', type: 'map', collection: 'input.orders', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' }, body: graphTask('send', { input: { actionId: 'send', params: { order: '${item}', position: '${index}' } } }), ...extra });

test('RC1 translates a loop, pinned child, run time limit and failure task without changing the source', () => {
  const d = { apiVersion: 'v1.1', name: 'Orders', timeout: 'P30D', onFailure: graphTask('report', { input: { actionId: 'report', params: { error: '${error}' } } }),
    nodes: [loop({ next: 'child' }), pinnedChild()] };
  const before = structuredClone(d);
  const translated = translateNativeDefinition(body(d));
  assert.deepEqual(translated, { flowRef: 'flow', definitionVersion: '12', definition: { apiVersion: 'v1.0', graph: {
    nodes: [d.nodes[0], { id: 'child', type: 'sub-flow', compiledPlanHash: pinnedChild().compiledPlanHash, input: pinnedChild().input, flowRef: 'invoice', definitionVersion: '3' }],
    timeout: 'P30D', onFailure: d.onFailure,
  } } });
  assert.deepEqual(d, before);
});

for (const mode of ['continue', 'fail-fast']) test(`RC1 translates a ${mode} loop with a pinned sub-flow body`, () => {
  const node = loop({ failurePolicy: { mode }, body: pinnedChild({ input: { order: '${item}', position: '${index}' } }) });
  const translated = translateNativeDefinition(body({ apiVersion: 'v1.1', nodes: [node] })).definition.graph.nodes[0];
  assert.equal(translated.body.flowRef, 'invoice');
  assert.equal(translated.body.definitionVersion, '3');
  assert.equal(translated.body.compiledPlanHash, node.body.compiledPlanHash);
  assert.deepEqual(translated.body.input, node.body.input);
  assert.deepEqual(translated.failurePolicy, { mode });
  assert.equal(Object.hasOwn(translated.body, 'flowId'), false);
  assert.equal(Object.hasOwn(translated.body, 'flowVersion'), false);
});

for (const [label, patch] of [
  ['more than 200 items', { maxItems: 201 }],
  ['zero items limit', { maxItems: 0 }],
  ['fractional items limit', { maxItems: 1.5 }],
  ['more than 10 workers', { maxConcurrency: 11 }],
  ['zero workers', { maxConcurrency: 0 }],
  ['fractional workers', { maxConcurrency: 1.5 }],
  ['threshold failure policy', { failurePolicy: { mode: 'min-success-count', minSuccessCount: 1 } }],
  ['extra policy field', { failurePolicy: { mode: 'continue', minSuccessCount: 1 } }],
  ['missing failure policy', { failurePolicy: undefined }],
  ['a body chain', { body: graphTask('send', { next: 'other' }) }],
  ['a nested loop', { body: loop() }],
  ['an unsupported task', { body: graphTask('send', { taskType: 'shell.exec' }) }],
  ['an unpinned child', { body: pinnedChild({ compiledPlanHash: undefined }) }],
]) test(`RC1 refuses ${label}, naming the loop`, () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.1', nodes: [loop(patch)] })),
    { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: orders' });
});

test('RC1 retains the v1.1 requirement for loops', () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [loop()] })),
    { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: orders' });
});

test('RC1 names a loop when refusing an unsupported failure policy', () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.1', nodes: [loop({ name: 'Send invoices', failurePolicy: { mode: 'min-success-ratio', minSuccessRatio: 0.5 } })] })),
    { statusCode: 422, message: 'Unsupported node: orders (Send invoices)' });
});

for (const [label, patch] of [
  ['missing digest', { compiledPlanHash: undefined }],
  ['invalid digest', { compiledPlanHash: 'untrusted' }],
  ['missing version', { flowVersion: undefined }],
  ['missing flow', { flowId: '' }],
  ['input that is a list', { input: [] }],
  ['input larger than 256 KiB', { input: { value: 'x'.repeat(256 * 1024) } }],
  ['workspace override', { workspaceId: 'other' }],
]) test(`RC1 refuses a child with ${label}`, () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [pinnedChild(patch)] })),
    { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: child' });
});

for (const apiVersion of ['v1.0', 'v1.1']) test(`RC1 accepts pinned sub-flows and flow settings in ${apiVersion}`, () => {
  const d = { apiVersion, nodes: [pinnedChild()], timeout: 'PT1H', onFailure: graphTask('report') };
  assert.equal(translateNativeDefinition(body(d)).definition.graph.timeout, 'PT1H');
});

for (const timeout of ['PT0S', 'P0D', 'P30DT0.001S', 'P1M', 'P1Y', 'P', 'PT', 'P1DT', 'PT-1S', '${input.timeout}', 42]) test(`RC1 refuses invalid run time limit ${timeout}`, () => {
  assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [graphTask('send')], timeout })),
    { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: timeout' });
});

for (const timeout of ['PT0.5S', 'P4W', 'P30D', 'PT720H', 'P0.5D']) test(`RC1 accepts fixed run time limit ${timeout}`, () => {
  assert.equal(translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [graphTask('send')], timeout })).definition.graph.timeout, timeout);
});

for (const onFailure of [graphTask('send'), graphTask('report', { next: 'send' }), { id: 'report', type: 'wait', duration: 'PT1S' }, graphTask('report', { taskType: 'shell.exec' })]) {
  test(`RC1 refuses invalid failure task ${onFailure.id}/${onFailure.type}/${onFailure.taskType}`, () => {
    assert.throws(() => translateNativeDefinition(body({ apiVersion: 'v1.0', nodes: [graphTask('send')], onFailure })), { code: 'NATIVE_DEFINITION_REJECTED' });
  });
}

test('RC1 applies native task availability checks to loop bodies and failure tasks', () => {
  const mongo = { id: 'query', type: 'task', taskType: 'db.query', input: { engine: 'mongo' } };
  for (const [definition, path] of [[{ nodes: [loop({ body: mongo })] }, '/nodes/0/body/input/engine'], [{ nodes: [graphTask('send')], onFailure: mongo }, '/onFailure/input/engine']]) {
    assert.throws(() => assertNativeStepsAvailable(definition, {}), error => {
      assert.equal(error.code, 'FLOW_VALIDATION_FAILED');
      assert.equal(error.errors[0].nodeId, 'query');
      assert.equal(error.errors[0].path, path);
      return true;
    });
  }
});

test('RC1 rejects body IDs shared with top-level steps or the failure task', () => {
  for (const definition of [
    { apiVersion: 'v1.1', nodes: [loop({ next: 'send' }), graphTask('send')] },
    { apiVersion: 'v1.1', nodes: [loop()], onFailure: graphTask('send') },
  ]) assert.throws(() => translateNativeDefinition(body(definition)), { code: 'NATIVE_DEFINITION_REJECTED', message: 'Unsupported node: send' });
});

for (const apiVersion of ['v1.0', 'v1.1']) test(`Platform events accept graph settings and pinned children in ${apiVersion}`, () => {
  const d = { apiVersion, nodes: [pinnedChild()], timeout: 'PT1H', onFailure: graphTask('report'), triggers: [{ kind: 'platform-event', topic: 'orders' }] };
  const graph = translateNativeDefinition(body(d)).definition.graph;
  assert.equal(graph.timeout, d.timeout);
  assert.deepEqual(graph.onFailure, d.onFailure);
  assert.equal(graph.nodes[0].flowRef, 'invoice');
});
test('Platform events accept v1.1 loops', () => {
  const d = { apiVersion: 'v1.1', nodes: [loop()], triggers: [{ kind: 'platform-event', topic: 'orders' }] };
  assert.deepEqual(translateNativeDefinition(body(d)).definition.graph.nodes, d.nodes);
});


test('Platform-event input declarations preserve object event inputs and refuse unstartable inputs', () => {
  const d = { ...definition(), triggers: [{ kind: 'platform-event', topic: 'orders' }] };
  const inputs = { event: { type: 'object', required: true }, count: { type: 'number', required: true, default: 0 } };
  assert.deepEqual(translateNativeDefinition(body({ ...d, inputs })).definition.graph.inputs, inputs);
  assert.equal(d.inputs, undefined);
  for (const inputs of [{ event: { type: 'string' } }, { count: { type: 'number', required: true } }]) {
    const name = Object.keys(inputs)[0];
    assert.throws(() => translateNativeDefinition(body({ ...d, inputs })), { statusCode: 422, message: `Unsupported node: inputs.${name}` });
  }
});
