import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import Ajv from 'ajv';
import { FLOW_VALIDATION_ERROR_CODES, validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(__dirname, '../../packages/internal-contracts/src');
const SCHEMA_PATH = resolve(SRC, 'flow-definition.json');
const FIXTURE_DIR = resolve(SRC, 'fixtures/flows');

test('invalid semantic fixtures preserve codes and node IDs with English messages and localization params', () => {
  const expected = [
    ['flw-e001-duplicate-id.json', 'FLW-E001', 'step-1', { nodeId: 'step-1' }],
    ['flw-e002-cycle.json', 'FLW-E002', 'a', { nodeId: 'a' }],
    ['flw-e003-dangling-ref.json', 'FLW-E003', 'start', { nodeId: 'start', target: 'ghost-node' }],
    ['flw-e004-unresolved-sub-flow.json', 'FLW-E004', 'call-child', { flowId: 'does-not-exist', flowVersion: 'v9.9' }],
    ['flw-e005-bad-expression.json', 'FLW-E005', 'decide', { expression: 'amount > > 100', engine: 'cel' }],
    ['flw-e006-unknown-task-type.json', 'FLW-E006', 'step-1', { taskType: 'not-in-catalog' }],
    ['flw-e007-bad-cron.json', 'FLW-E007', 'triggers[0]', { schedule: '0 9' }],
    ['flw-e008-bad-duration.json', 'FLW-E008', 'pause', { duration: '30 seconds', nodeId: 'pause' }],
    ['flw-e009-branch-arity.json', 'FLW-E009', 'decide', { nodeId: 'decide' }]
  ];
  assert.deepEqual(readdirSync(resolve(FIXTURE_DIR, 'invalid')).filter((name) => /^flw-e00[1-9].*\.json$/.test(name)).sort(), expected.map(([name]) => name));
  for (const [name, code, nodeId, params] of expected) {
    const definition = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'invalid', name), 'utf8'));
    const result = validateFlowDefinition(definition, {
      resolveSubFlow: () => false,
      ...(code === 'FLW-E006' ? { taskTypeCatalog: ['known-type'] } : {})
    });
    assert.equal(result.ok, false, name);
    assert.deepEqual(result.errors.map((error) => [error.code, error.nodeId]), [[code, nodeId]], name);
    const error = result.errors[0];
    assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'nodeId', 'params']);
    assert.equal(typeof error.message, 'string');
    assert.deepEqual(error.params, params);
    assert.doesNotMatch(error.message, /\b(?:nodo|flujo|rama)\b|[áéíóúñü¿¡]/i);
    for (const value of Object.values(params)) assert.ok(error.message.includes(value), `${name}: missing ${value}`);
  }
});

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
const mapping = JSON.parse(readFileSync(resolve(SRC, 'flow-definition-mapping.json'), 'utf8'));

function compile() {
  const ajv = new Ajv({ strict: false, allErrors: true });
  return ajv.compile(schema);
}

function errorsFor(doc) {
  const validate = compile();
  validate(doc);
  return validate.errors ?? [];
}

function validDoc(overrides = {}) {
  return {
    apiVersion: 'v1.0',
    name: 'contract-flow',
    nodes: [{ id: 'n1', type: 'task', taskType: 'noop' }],
    ...overrides
  };
}

test('flow-definition: schema artifact exposes the expected identity fields', () => {
  assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(schema.$id, 'flow-definition');
  assert.deepEqual(schema.required.includes('apiVersion'), true);
  assert.deepEqual(schema.required.includes('name'), true);
  assert.deepEqual(schema.required.includes('nodes'), true);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.apiVersion.enum, ['v1.0', 'v1.1']);
});

test('flow-definition: all example fixtures validate with zero errors', () => {
  const fixtures = readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json'));
  assert.ok(fixtures.length >= 5, `expected at least five fixtures, found ${fixtures.length}`);
  for (const file of fixtures) {
    const doc = JSON.parse(readFileSync(resolve(FIXTURE_DIR, file), 'utf8'));
    const validate = compile();
    const ok = validate(doc);
    assert.equal(ok, true, `${file} should validate, errors: ${JSON.stringify(validate.errors)}`);
  }
});

test('flow-definition: each named fixture is present', () => {
  const names = readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json'));
  for (const expected of ['minimal-3-node.json', 'branch-retry.json', 'parallel-fan-out.json', 'human-approval.json', 'sub-flow-ref.json']) {
    assert.ok(names.includes(expected), `missing fixture ${expected}`);
  }
});

test('flow-definition: document missing apiVersion fails with a required violation', () => {
  const { apiVersion, ...rest } = validDoc();
  void apiVersion;
  const errors = errorsFor(rest);
  assert.ok(
    errors.some((e) => e.keyword === 'required' && e.params.missingProperty === 'apiVersion'),
    JSON.stringify(errors)
  );
});

test('flow-definition: document with apiVersion v99.0 fails with an enum violation', () => {
  const errors = errorsFor(validDoc({ apiVersion: 'v99.0' }));
  assert.ok(
    errors.some((e) => e.keyword === 'enum' && e.instancePath === '/apiVersion'),
    JSON.stringify(errors)
  );
});

test('flow-definition: node missing id fails with a required violation referencing id', () => {
  const errors = errorsFor(validDoc({ nodes: [{ type: 'task', taskType: 'noop' }] }));
  assert.ok(
    errors.some((e) => e.keyword === 'required' && e.params.missingProperty === 'id'),
    JSON.stringify(errors)
  );
});

test('flow-definition: node of type loop fails with an enum violation on type', () => {
  const errors = errorsFor(validDoc({ nodes: [{ id: 'n1', type: 'loop' }] }));
  assert.ok(
    errors.some((e) => e.keyword === 'enum' && e.instancePath === '/nodes/0/type'),
    JSON.stringify(errors)
  );
});

test('flow-definition: unknown top-level field fails with an additionalProperties violation', () => {
  const errors = errorsFor(validDoc({ unknownField: true }));
  assert.ok(
    errors.some((e) => e.keyword === 'additionalProperties' && e.params.additionalProperty === 'unknownField'),
    JSON.stringify(errors)
  );
});

test('flow-definition: trigger with unknown kind fails with an enum violation', () => {
  const errors = errorsFor(validDoc({ triggers: [{ kind: 'timer' }] }));
  assert.ok(
    errors.some((e) => e.keyword === 'enum' && e.instancePath === '/triggers/0/kind'),
    JSON.stringify(errors)
  );
});

test('flow-definition: input with unsupported type fails with an enum violation', () => {
  const errors = errorsFor(validDoc({ inputs: { startDate: { type: 'date' } } }));
  assert.ok(
    errors.some((e) => e.keyword === 'enum' && e.instancePath === '/inputs/startDate/type'),
    JSON.stringify(errors)
  );
});

test('flow-definition: sub-flow can select the latest published version at publication', () => {
  assert.deepEqual(errorsFor(validDoc({ nodes: [{ id: 'n1', type: 'sub-flow', flowId: 'child' }] })), []);
});

test('flow-definition: valid cron trigger and parallel/branches node validate', () => {
  const cron = compile()(validDoc({ triggers: [{ kind: 'cron', schedule: '0 9 * * 1-5' }] }));
  assert.equal(cron, true);

  const parallel = compile()(validDoc({
    nodes: [
      { id: 'p1', type: 'parallel', branches: ['a', 'b'] },
      { id: 'a', type: 'task', taskType: 't' },
      { id: 'b', type: 'task', taskType: 't' }
    ]
  }));
  assert.equal(parallel, true);
});

test('flow-definition: canvasMetadata is optional and free-form', () => {
  assert.equal(compile()(validDoc()), true);
  assert.equal(compile()(validDoc({ canvasMetadata: { nodes: { n1: { x: 1, y: 2 } }, zoom: 1.5 } })), true);
});

test('flow-definition-mapping: carries all nine error codes bound to the schema', () => {
  assert.equal(mapping.schemaId, schema.$id);
  assert.equal(mapping.errorCodes.find(({ code }) => code === 'FLW-E002').rule, FLOW_VALIDATION_ERROR_CODES['FLW-E002']);
  const bindings = mapping.errorCodes.map(({ code, rule, kind }) => [code, rule, kind]);
  assert.deepEqual(bindings.slice(0, 9), [
    ['FLW-E001', 'Node IDs MUST be unique within the flow document', 'graph'],
    ['FLW-E002', 'The node graph MUST be acyclic (no cycle reachable via next, onError, branches, steps, or arm edges)', 'graph'],
    ['FLW-E003', 'Every node ID referenced in an edge MUST exist in the nodes array', 'graph'],
    ['FLW-E004', "Every sub-flow node's flowId + flowVersion reference MUST be resolvable at validation time when a resolver is provided", 'reference'],
    ['FLW-E005', 'Expression strings MUST be parseable by the configured expression engine', 'expression'],
    ['FLW-E006', 'Every taskType value MUST exist in the task-type catalog provided to the validator', 'catalog'],
    ['FLW-E007', 'A cron trigger schedule field MUST be a valid POSIX cron expression (5 or 6 fields)', 'trigger'],
    ['FLW-E008', "A wait node's duration field MUST be a valid ISO 8601 duration string", 'node'],
    ['FLW-E009', 'A branch node MUST have at least two condition arms or one condition arm plus a default arm', 'node']
  ]);
  assert.equal(new Set(bindings.map(([code]) => code)).size, bindings.length);
  const mapBindings = bindings.slice(9);
  assert.ok(mapBindings.length >= 3);
  for (const [code, rule, kind] of mapBindings) {
    assert.match(code, /^FLW-E\d{3}$/);
    assert.ok(Number(code.slice(5)) > 9);
    assert.ok(rule);
    assert.ok(kind);
  }
});

test('flow-definition: map fields and failure policies are structurally constrained', () => {
  const validate = compile();
  const map = {
    id: 'map-items',
    type: 'map',
    collection: '[1, 2]',
    maxItems: 2,
    maxConcurrency: 1,
    failurePolicy: { mode: 'fail-fast' },
    body: { id: 'process-item', type: 'task', taskType: 'noop' }
  };
  function check(node, expected, apiVersion = 'v1.1') {
    assert.equal(validate(validDoc({ apiVersion, nodes: [node] })), expected, JSON.stringify(node));
  }

  check(map, true);
  check(map, false, 'v1.0');
  check({ ...map, body: { id: 'child', type: 'sub-flow', flowId: 'flow', flowVersion: '1' } }, true);
  check({ ...map, body: { id: 'wait', type: 'wait', duration: 'PT1S' } }, false);
  for (const field of ['collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body']) {
    const node = { ...map };
    delete node[field];
    check(node, false);
  }

  for (const field of ['maxItems', 'maxConcurrency']) {
    for (const value of [1, 1_000_000]) check({ ...map, [field]: value }, true);
    for (const value of [0, -1, 1.5, '1']) check({ ...map, [field]: value }, false);
  }

  for (const mode of ['fail-fast', 'continue']) {
    check({ ...map, failurePolicy: { mode } }, true);
    check({ ...map, failurePolicy: { mode, minSuccessCount: 1 } }, false);
    check({ ...map, failurePolicy: { mode, minSuccessRatio: 1 } }, false);
  }
  check({ ...map, failurePolicy: { mode: 'unknown' } }, false);

  for (const [mode, threshold, otherThreshold, validValues, invalidValues] of [
    ['min-success-count', 'minSuccessCount', 'minSuccessRatio', [1], [0, 1.5]],
    ['min-success-ratio', 'minSuccessRatio', 'minSuccessCount', [0.5, 1], [0, 1.01, '0.5']]
  ]) {
    check({ ...map, failurePolicy: { mode } }, false);
    check({ ...map, failurePolicy: { mode, [otherThreshold]: 1 } }, false);
    for (const value of validValues) {
      check({ ...map, failurePolicy: { mode, [threshold]: value } }, true);
      check({ ...map, failurePolicy: { mode, [threshold]: value, [otherThreshold]: 1 } }, false);
    }
    for (const value of invalidValues) {
      check({ ...map, failurePolicy: { mode, [threshold]: value } }, false);
    }
  }

  assert.equal(mapping.mapSemantics.outputOrder, 'item-index');
  check({ ...map, outputOrder: 'completion' }, false);
});

test('flow-definition-mapping: Temporal mapping covers task->RetryPolicy and approval->signal', () => {
  const byDsl = new Map(mapping.temporalMapping.map((row) => [row.dsl, row.temporal]));
  assert.match(byDsl.get('task+retryPolicy'), /per-activity RetryPolicy/i);
  assert.match(byDsl.get('approval'), /signal/i);
  assert.match(byDsl.get('sub-flow'), /child workflow/i);
  assert.match(byDsl.get('trigger.cron'), /Schedule/i);
});

test('flow-definition-mapping: evolution policy pins the current apiVersion enum', () => {
  assert.deepEqual(mapping.evolutionPolicy.currentVersions, schema.properties.apiVersion.enum);
  assert.equal(mapping.evolutionPolicy.versionField, 'apiVersion');
  assert.ok(mapping.evolutionPolicy.rules.length >= 3);
});

test('flow-definition-mapping: expression engine records CEL/cel-js per ADR-11', () => {
  assert.equal(mapping.expressionEngine.language, 'CEL');
  assert.equal(mapping.expressionEngine.implementation, 'cel-js');
  assert.equal(mapping.expressionEngine.adr, 'ADR-11');
});

test('v1.1 event triggers retain topic and filter alongside loops and sub-flows', () => {
  const validate = new Ajv({ strict: false }).compile(JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')));
  const definition = { apiVersion: 'v1.1', name: 'Events with children',
    triggers: [{ kind: 'platform-event', topic: 'orders', filter: { status: 'ready' } }],
    nodes: [{ id: 'orders', type: 'map', collection: '${input.orders}', maxItems: 10, maxConcurrency: 2,
      failurePolicy: { mode: 'continue' }, body: { id: 'child', type: 'sub-flow', flowId: 'invoice', flowVersion: '1' } }],
  };
  assert.equal(validate(definition), true, JSON.stringify(validate.errors));
});
