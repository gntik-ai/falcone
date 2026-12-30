import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  validateFlowDefinition,
  FLOW_VALIDATION_ERROR_CODES,
  defaultExpressionEngine,
  findUnusableStepName
} from '../../packages/internal-contracts/src/flow-definition-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INVALID_DIR = resolve(__dirname, '../../packages/internal-contracts/src/fixtures/flows/invalid');

function loadInvalid(name) {
  return JSON.parse(readFileSync(resolve(INVALID_DIR, name), 'utf8'));
}

function codes(result) {
  return result.errors.map((e) => e.code);
}

test('error-code table publishes FLW-E001 through FLW-E009 with descriptions', () => {
  const keys = Object.keys(FLOW_VALIDATION_ERROR_CODES);
  for (let n = 1; n <= 9; n += 1) {
    const code = `FLW-E00${n}`;
    assert.ok(keys.includes(code), `missing ${code}`);
    assert.equal(typeof FLOW_VALIDATION_ERROR_CODES[code], 'string');
    assert.ok(FLOW_VALIDATION_ERROR_CODES[code].length > 0);
  }
  assert.equal(keys.length, 9);
});

test('error output adds only params to {code, nodeId, message}', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'shape',
    nodes: [{ id: 'start', type: 'task', taskType: 't', next: 'ghost' }]
  });
  assert.equal(result.ok, false);
  const err = result.errors[0];
  assert.deepEqual(Object.keys(err).sort(), ['code', 'message', 'nodeId', 'params']);
  assert.equal(err.nodeId, 'start');
  assert.match(err.code, /^FLW-E00\d$/);
});

test('FLW-E001: duplicate node IDs are reported, unique IDs are not', () => {
  const dup = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'dup',
    nodes: [
      { id: 'step-1', type: 'task', taskType: 't' },
      { id: 'step-1', type: 'task', taskType: 't' }
    ]
  });
  assert.ok(codes(dup).includes('FLW-E001'));
  const e001 = dup.errors.find((e) => e.code === 'FLW-E001');
  assert.equal(e001.nodeId, 'step-1');
  assert.equal(e001.message, 'Duplicate node ID "step-1"; node IDs must be unique within the flow.');
  assert.deepEqual(e001.params, { nodeId: 'step-1' });

  const unique = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'unique',
    nodes: [
      { id: 'a', type: 'task', taskType: 't' },
      { id: 'b', type: 'task', taskType: 't' }
    ]
  });
  assert.ok(!codes(unique).includes('FLW-E001'));
});

test('FLW-E001: fixture flw-e001-duplicate-id triggers the code', () => {
  const result = validateFlowDefinition(loadInvalid('flw-e001-duplicate-id.json'));
  assert.ok(codes(result).includes('FLW-E001'));
});

test('FLW-E002: a two-node cycle is reported', () => {
  const result = validateFlowDefinition(loadInvalid('flw-e002-cycle.json'));
  assert.ok(codes(result).includes('FLW-E002'));
});

test('FLW-E002: a self-loop is reported', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'self',
    nodes: [{ id: 'a', type: 'task', taskType: 't', next: 'a' }]
  });
  assert.ok(codes(result).includes('FLW-E002'));
  const e002 = result.errors.find((e) => e.code === 'FLW-E002');
  assert.equal(e002.message, 'The node graph contains a cycle reachable from node "a".');
  assert.deepEqual(e002.params, { nodeId: 'a' });
});

test('FLW-E002: a longer cycle through sequence/branch edges is reported', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'long-cycle',
    nodes: [
      { id: 'seq', type: 'sequence', steps: ['t1'] },
      { id: 't1', type: 'task', taskType: 't', next: 'br' },
      {
        id: 'br',
        type: 'branch',
        arms: [
          { when: 'x > 1', next: 'seq' },
          { when: 'x <= 1', next: 't1' }
        ]
      }
    ]
  });
  assert.ok(codes(result).includes('FLW-E002'));
});

test('FLW-E002: an acyclic diamond is NOT flagged as a cycle', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'diamond',
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['left', 'right'], next: 'join' },
      { id: 'left', type: 'task', taskType: 't', next: 'join' },
      { id: 'right', type: 'task', taskType: 't', next: 'join' },
      { id: 'join', type: 'task', taskType: 't' }
    ]
  });
  assert.ok(!codes(result).includes('FLW-E002'), JSON.stringify(result.errors));
});

test('FLW-E003: a dangling reference is reported and a cycle is not invented from it', () => {
  const result = validateFlowDefinition(loadInvalid('flw-e003-dangling-ref.json'));
  assert.ok(codes(result).includes('FLW-E003'));
  assert.ok(!codes(result).includes('FLW-E002'));
  const e003 = result.errors.find((e) => e.code === 'FLW-E003');
  assert.equal(e003.message, 'Node "start" references unknown node "ghost-node".');
  assert.deepEqual(e003.params, { nodeId: 'start', target: 'ghost-node' });
});

test('FLW-E004: sub-flow references are checked only when a resolver is supplied', () => {
  const doc = loadInvalid('flw-e004-unresolved-sub-flow.json');

  const withoutResolver = validateFlowDefinition(doc);
  assert.ok(!codes(withoutResolver).includes('FLW-E004'), 'no resolver -> rule is a no-op');

  const withResolver = validateFlowDefinition(doc, { resolveSubFlow: () => false });
  assert.ok(codes(withResolver).includes('FLW-E004'));
  const e004 = withResolver.errors.find((e) => e.code === 'FLW-E004');
  assert.equal(e004.message, 'Sub-flow reference does-not-exist@v9.9 could not be resolved.');
  assert.deepEqual(e004.params, { flowId: 'does-not-exist', flowVersion: 'v9.9' });

  const resolved = validateFlowDefinition(doc, { resolveSubFlow: () => true });
  assert.ok(!codes(resolved).includes('FLW-E004'));
});

test('FLW-E004: resolver receives the flowId + flowVersion reference', () => {
  const seen = [];
  validateFlowDefinition(loadInvalid('flw-e004-unresolved-sub-flow.json'), {
    resolveSubFlow: (ref) => {
      seen.push(ref);
      return true;
    }
  });
  assert.deepEqual(seen, [{ flowId: 'does-not-exist', flowVersion: 'v9.9' }]);
});

test('FLW-E005: an unparseable CEL expression is reported via the default engine', () => {
  const result = validateFlowDefinition(loadInvalid('flw-e005-bad-expression.json'));
  assert.ok(codes(result).includes('FLW-E005'));
  const e005 = result.errors.find((e) => e.code === 'FLW-E005');
  assert.equal(e005.message, 'Expression "amount > > 100" cannot be parsed by the cel engine.');
  assert.deepEqual(e005.params, { expression: 'amount > > 100', engine: 'cel' });
});

test('FLW-E005: a well-formed CEL expression is accepted by the default engine', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'ok-expr',
    nodes: [
      {
        id: 'decide',
        type: 'branch',
        arms: [
          { when: 'amount > 100 && status == "active"', next: 'a' },
          { when: 'amount <= 100', next: 'b' }
        ]
      },
      { id: 'a', type: 'task', taskType: 't' },
      { id: 'b', type: 'task', taskType: 't' }
    ]
  });
  assert.ok(!codes(result).includes('FLW-E005'), JSON.stringify(result.errors));
});

test('FLW-E005: the expression engine is an injectable seam', () => {
  const calls = [];
  const rejectAll = {
    name: 'stub',
    parse(expression) {
      calls.push(expression);
      return { ok: false };
    }
  };
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'stub-engine',
    nodes: [
      {
        id: 'decide',
        type: 'branch',
        arms: [
          { when: 'a', next: 'x' },
          { when: 'b', next: 'y' }
        ]
      },
      { id: 'x', type: 'task', taskType: 't' },
      { id: 'y', type: 'task', taskType: 't' }
    ]
  }, { expressionEngine: rejectAll });
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(codes(result).filter((c) => c === 'FLW-E005').length, 2);
  assert.equal(result.errors[0].message, 'Expression "a" cannot be parsed by the stub engine.');
  assert.deepEqual(result.errors[0].params, { expression: 'a', engine: 'stub' });
});

test('defaultExpressionEngine wraps CEL and reports parse success/failure', () => {
  assert.equal(defaultExpressionEngine.name, 'cel');
  assert.equal(defaultExpressionEngine.parse('amount > 100').ok, true);
  assert.equal(defaultExpressionEngine.parse('amount > > 100').ok, false);
});

test('FLW-E006: unknown taskType is reported only when a catalog is supplied', () => {
  const doc = loadInvalid('flw-e006-unknown-task-type.json');

  const withoutCatalog = validateFlowDefinition(doc);
  assert.ok(!codes(withoutCatalog).includes('FLW-E006'), 'no catalog -> rule is a no-op');

  const withCatalog = validateFlowDefinition(doc, { taskTypeCatalog: ['known-type'] });
  assert.ok(codes(withCatalog).includes('FLW-E006'));
  const e006 = withCatalog.errors.find((e) => e.code === 'FLW-E006');
  assert.equal(e006.message, 'Unknown task type "not-in-catalog"; it is not in the task-type catalog.');
  assert.deepEqual(e006.params, { taskType: 'not-in-catalog' });

  const known = validateFlowDefinition(doc, { taskTypeCatalog: ['not-in-catalog'] });
  assert.ok(!codes(known).includes('FLW-E006'));
});

test('FLW-E007: an invalid cron schedule is reported, 5- and 6-field schedules pass', () => {
  const bad = validateFlowDefinition(loadInvalid('flw-e007-bad-cron.json'));
  assert.ok(codes(bad).includes('FLW-E007'));
  const e007 = bad.errors.find((e) => e.code === 'FLW-E007');
  assert.equal(e007.message, 'Cron schedule "0 9" is not a valid POSIX cron expression (5 or 6 fields).');
  assert.deepEqual(e007.params, { schedule: '0 9' });

  const fiveField = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'cron5',
    triggers: [{ kind: 'cron', schedule: '0 9 * * 1-5' }],
    nodes: [{ id: 'n', type: 'task', taskType: 't' }]
  });
  assert.ok(!codes(fiveField).includes('FLW-E007'));

  const sixField = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'cron6',
    triggers: [{ kind: 'cron', schedule: '0 0 9 * * 1-5' }],
    nodes: [{ id: 'n', type: 'task', taskType: 't' }]
  });
  assert.ok(!codes(sixField).includes('FLW-E007'));
});

test('FLW-E008: an invalid wait duration is reported, ISO 8601 durations pass', () => {
  const bad = validateFlowDefinition(loadInvalid('flw-e008-bad-duration.json'));
  assert.ok(codes(bad).includes('FLW-E008'));
  const e008 = bad.errors.find((e) => e.code === 'FLW-E008');
  assert.equal(e008.message, 'Duration "30 seconds" of wait node "pause" is not a valid ISO 8601 duration.');
  assert.deepEqual(e008.params, { duration: '30 seconds', nodeId: 'pause' });

  for (const duration of ['PT30S', 'PT5M', 'P1D', 'P1DT2H30M', 'PT0.5S']) {
    const ok = validateFlowDefinition({
      apiVersion: 'v1.0',
      name: 'wait-ok',
      nodes: [
        { id: 'w', type: 'wait', duration, next: 'n' },
        { id: 'n', type: 'task', taskType: 't' }
      ]
    });
    assert.ok(!codes(ok).includes('FLW-E008'), `${duration} should be valid`);
  }
});

test('FLW-E009: a branch with one arm and no default is reported', () => {
  const result = validateFlowDefinition(loadInvalid('flw-e009-branch-arity.json'));
  assert.ok(codes(result).includes('FLW-E009'));
  const e009 = result.errors.find((e) => e.code === 'FLW-E009');
  assert.equal(e009.message, 'Branch "decide" needs at least two arms, or one arm plus a default edge.');
  assert.deepEqual(e009.params, { nodeId: 'decide' });
});

test('FLW-E009: one arm plus a default is sufficient', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'arm-plus-default',
    nodes: [
      {
        id: 'decide',
        type: 'branch',
        arms: [{ when: 'x > 1', next: 'a' }],
        default: 'b'
      },
      { id: 'a', type: 'task', taskType: 't' },
      { id: 'b', type: 'task', taskType: 't' }
    ]
  });
  assert.ok(!codes(result).includes('FLW-E009'), JSON.stringify(result.errors));
});

test('a fully well-formed flow returns ok:true and an empty error list', () => {
  const result = validateFlowDefinition({
    apiVersion: 'v1.0',
    name: 'clean',
    triggers: [{ kind: 'cron', schedule: '0 9 * * 1-5' }],
    nodes: [
      { id: 'a', type: 'task', taskType: 'known', next: 'wait' },
      { id: 'wait', type: 'wait', duration: 'PT10S', next: 'decide' },
      {
        id: 'decide',
        type: 'branch',
        arms: [
          { when: 'amount > 100', next: 'b' },
          { when: 'amount <= 100', next: 'c' }
        ]
      },
      { id: 'b', type: 'task', taskType: 'known' },
      { id: 'c', type: 'sub-flow', flowId: 'child', flowVersion: 'v1.0' }
    ]
  }, {
    taskTypeCatalog: ['known'],
    resolveSubFlow: () => true
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test('all five canonical fixtures pass the semantic validator with the proper seams', () => {
  const FIXTURE_DIR = resolve(__dirname, '../../packages/internal-contracts/src/fixtures/flows');
  const taskTypeCatalog = [
    'fetch-record', 'transform-record', 'persist-record',
    'manual-review', 'auto-approve',
    'enrich-email', 'enrich-phone', 'enrich-address', 'merge-profile',
    'publish-document', 'prepare-batch', 'record-completion'
  ];
  for (const file of ['minimal-3-node.json', 'branch-retry.json', 'parallel-fan-out.json', 'human-approval.json', 'sub-flow-ref.json']) {
    const doc = JSON.parse(readFileSync(resolve(FIXTURE_DIR, file), 'utf8'));
    const result = validateFlowDefinition(doc, { taskTypeCatalog, resolveSubFlow: () => true });
    assert.equal(result.ok, true, `${file}: ${JSON.stringify(result.errors)}`);
    const native = validateFlowDefinition(doc, { nativeFlow: true, taskTypeCatalog, resolveSubFlow: () => true });
    assert.equal(native.ok, true, `${file}: ${JSON.stringify(native.errors)}`);
  }
});

test('an unterminated string literal full of escaped quotes is scanned once', { timeout: 5000 }, () => {
  for (const quote of ['"', "'"]) {
    const started = performance.now();
    findUnusableStepName(quote + `\\${quote}`.repeat(100_000), ['ask']);
    assert.ok(performance.now() - started < 1000);
  }
  assert.equal(findUnusableStepName('x == "nodes.ask"', ['ask']), undefined);
  assert.equal(findUnusableStepName("x == 'a\\'' && nodes.ask.output", ['ask']), 'ask');
});

test('task templates scan nested values with native escapes, strings and map braces', () => {
  const validate = (input) => validateFlowDefinition({ nodes: [{ id: 'save', type: 'task', input }] }, { nativeFlow: true });
  for (const literal of ['$${nodes.ask.output}', '\\${nodes.ask.output}', 'plain { text', '${{"key": "}"}["key"]}', '${input["format"]}', '${nodes.summary.output["format"]}']) {
    assert.equal(validate({ nested: [literal] }).ok, true, literal);
  }
  for (const expression of ['nodes.ask.output', 'input.format', 'nodes.summary.output.format']) {
    const result = validate({ nested: [{ value: '${' + expression + '}' }] });
    const diagnostic = result.errors.find((error) => error.code === 'FLW-E005');
    assert.equal(diagnostic.nodeId, 'save');
    assert.equal(diagnostic.params.expression, expression);
    assert.match(diagnostic.message, /rename/i);
  }
  assert.equal(validate('${input.text').errors[0].code, 'FLW-E005');
});

test('wait duration templates are parsed while literal durations retain their validation', () => {
  const validate = (duration) => validateFlowDefinition({ nodes: [{ id: 'pause', type: 'wait', duration }] }, { nativeFlow: true });
  assert.equal(validate('${input.delay}').ok, true);
  assert.equal(validate('PT1S').ok, true);
  assert.equal(validate('${input.format}').errors[0].code, 'FLW-E005');
  assert.ok(validate('${input.delay').errors.some((error) => error.code === 'FLW-E005'));
  assert.ok(validate('invalid').errors.some((error) => error.code === 'FLW-E008'));
});

test('native templates reject lexer errors without changing branch parsing', () => {
  const branch = { nodes: [
    { id: 'check', type: 'branch', arms: [{ when: 'input.a @', next: 'done' }], default: 'done' },
    { id: 'done', type: 'task', taskType: 't' },
  ] };
  assert.equal(validateFlowDefinition(branch).ok, true);
  assert.equal(validateFlowDefinition(branch, { nativeFlow: true }).ok, true);
  for (const expression of ['input.a @', 'input.a;', '@input.a', 'input.a && `x`']) {
    const task = { nodes: [{ id: 'save', type: 'task', input: '${' + expression + '}' }] };
    assert.equal(validateFlowDefinition(task).ok, true);
    assert.equal(validateFlowDefinition(task, { nativeFlow: true }).errors[0].code, 'FLW-E005');
  }
  for (const expression of ['input.a // comment @', 'input.a + 1', 'input.a == "@;`"']) {
    assert.equal(validateFlowDefinition({ nodes: [{ id: 'save', type: 'task', input: '${' + expression + '}' }] }, { nativeFlow: true }).ok, true);
  }
});

test('native wait templates must span the entire duration exactly once', () => {
  for (const duration of ['${a}${b}', '${a} ${b}', '${a}}']) {
    const result = validateFlowDefinition({ nodes: [{ id: 'pause', type: 'wait', duration }] }, { nativeFlow: true });
    assert.ok(result.errors.some(({ code }) => code === 'FLW-E008'), duration);
  }
});

test('an unclosed native template explains the missing closing brace', () => {
  const result = validateFlowDefinition({ nodes: [{ id: 'save', type: 'task', input: '${input.text' }] }, { nativeFlow: true });
  assert.equal(result.errors[0].params.reason, 'unclosedTemplate');
  assert.ok(result.errors[0].message.includes("missing the closing '}'"));
});


test('Temporal flows reject native-only timezone rather than silently using UTC', () => {
  const result = validateFlowDefinition({ apiVersion: 'v1.0', name: 'Timezone',
    nodes: [{ id: 'wait', type: 'wait', duration: 'PT1M' }],
    triggers: [{ kind: 'cron', schedule: '* * * * *', options: { timezone: 'Europe/Madrid' } }],
  });
  assert.ok(result.errors.some(error => error.code === 'FLW-E007' && error.message.includes('native schedules only')));
});

test('FLW-E004: unresolved latest published sub-flow omits the absent version', () => {
  const result = validateFlowDefinition({ apiVersion: 'v1.1', name: 'Parent', nodes: [{ id: 'child', type: 'sub-flow', flowId: 'unpublished' }] }, { resolveSubFlow: () => false });
  assert.equal(result.errors.find(error => error.code === 'FLW-E004').message, 'Sub-flow reference unpublished could not be resolved.');
});

test('native loop limits report each field and leave Temporal validation unchanged', () => {
  const loop = { id: 'loop', type: 'map', collection: '${input.items}', maxItems: 200, maxConcurrency: 10, failurePolicy: { mode: 'continue' }, body: { id: 'body', type: 'task', taskType: 'http.request' } };
  for (const [field, value] of [['maxItems', 201], ['maxConcurrency', 11], ['failurePolicy', { mode: 'min-success-count', minSuccessCount: 1 }]]) {
    const definition = { apiVersion: 'v1.1', nodes: [{ ...loop, [field]: value }] };
    const result = validateFlowDefinition(definition, { nativeFlow: true });
    assert.ok(result.errors.some(error => error.nodeId === 'loop' && error.path === `/nodes/0/${field}` && error.code === 'NATIVE_LIMIT_UNSUPPORTED'));
    assert.equal(validateFlowDefinition(definition).errors.some(error => error.code === 'NATIVE_LIMIT_UNSUPPORTED'), false);
  }
  assert.equal(validateFlowDefinition({ apiVersion: 'v1.1', nodes: [loop], timeout: 'P30D' }, { nativeFlow: true }).ok, true);
  for (const timeout of ['PT0S', 'P0D', 'P31D', 'not-a-duration']) {
    assert.ok(validateFlowDefinition({ apiVersion: 'v1.1', nodes: [loop], timeout }, { nativeFlow: true }).errors.some(error => error.path === '/timeout'));
  }
});

for (const [label, node] of [
  ['map collection', { id: 'loop', type: 'map', collection: '${input.items', body: { id: 'body', type: 'task', taskType: 'http.request' } }],
  ['sub-flow input', { id: 'child', type: 'sub-flow', flowId: 'published-child', input: { value: '${input.' } }],
  ['loop body sub-flow input', { id: 'loop', type: 'map', collection: '${input.items}', body: { id: 'child', type: 'sub-flow', flowId: 'published-child', input: { value: '${input.' } } }],
]) {
  test(`native ${label} rejects unclosed templates`, () => {
    const definition = { apiVersion: 'v1.1', nodes: [node] };
    const result = validateFlowDefinition(definition, { nativeFlow: true });
    const expectedId = label === 'map collection' ? 'loop' : 'child';
    assert.ok(result.errors.some(error => error.code === 'FLW-E005' && error.nodeId === expectedId && error.params.reason === 'unclosedTemplate'));
    assert.equal(validateFlowDefinition(definition).errors.some(error => error.code === 'FLW-E005'), false);
  });
}
