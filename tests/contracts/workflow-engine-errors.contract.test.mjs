import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { harness, identity, flowId, runId } from '../support/workflow-backend.mjs';
import { ENGINE_ERRORS, ENGINE_OPERATIONS } from '../support/workflow-engine-errors.mjs';

// The reasons are derived from the pinned artifacts themselves, never from the table under test.
const pin = path => new URL(`../../docs/contracts/workflow/${path}`, import.meta.url);
const read = path => readFileSync(pin(path), 'utf8');
const contracts = 'upstream-additive/packages/engine-api/contracts';
const schemaFiles = ['engine-run-v1-alpha2', 'engine-run-controls-v1', 'engine-definition-v1'].map(name => `${contracts}/${name}/schema.json`);
const fixtureFiles = [
  `${contracts}/engine-run-controls-v1/start-before-fixtures.json`,
  `${contracts}/engine-definition-v1/fixtures.json`,
  'upstream/packages/engine-api/contracts/engine-run-v1-alpha2/fixtures.json',
  'inventory.json',
];

function walk(value, visit) {
  if (!value || typeof value !== 'object') return;
  visit(value);
  for (const child of Object.values(value)) walk(child, visit);
}

// `Definition:reason` for every schema definition that constrains a `reason` or `code` string.
function schemaReasons() {
  const found = new Set();
  for (const file of schemaFiles) {
    for (const [name, definition] of Object.entries(JSON.parse(read(file)).definitions)) {
      walk(definition, node => {
        for (const field of ['reason', 'code']) {
          const rule = node.properties?.[field];
          for (const value of rule?.enum ?? (rule?.const ? [rule.const] : [])) found.add(`${name}:${value}`);
        }
      });
    }
  }
  return found;
}
// Definition refusals are written by the contract implementation and its fixtures, not only by the schema.
// Every snake_case literal in the implementation is a refusal reason except the one input kind.
function implementationReasons() {
  const source = read(`${contracts}/engine-definition-v1/contract.mjs`);
  return new Set([...source.matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)].map(match => match[1]).filter(value => value !== 'previous_output'));
}
function fixtureReasons() {
  const found = new Set();
  for (const file of fixtureFiles) {
    walk(JSON.parse(read(file)), node => {
      if (typeof node.reason === 'string' && /^[a-z]+(_[a-z]+)+$/.test(node.reason)) found.add(node.reason);
    });
  }
  return found;
}

// The pinned OpenAPI and fixtures name the operation and status beside the reason.
const FIXED_PATHS = { '/definitions': 'publish', '/runs': 'list' };
function operationOf(method, path) {
  if (path === '/runs' && method === 'POST') return 'start';
  if (/^\/runs\/[^/]+$/.test(path)) return 'get';
  return FIXED_PATHS[path];
}
const combination = (operation, status, reason) => `${operation} ${status} ${reason}`;

function openApiCombinations() {
  const api = JSON.parse(read('upstream/packages/engine-api/openapi/runs.yaml'));
  const found = [];
  for (const [path, methods] of Object.entries(api.paths)) {
    for (const [method, { responses }] of Object.entries(methods)) {
      for (const [status, reply] of Object.entries(responses).filter(([status]) => status >= 400)) {
        const body = reply.content['application/json'].schema;
        for (const { $ref } of body.oneOf ?? [body]) {
          const { properties } = api.components.schemas[$ref.split('/').at(-1)];
          const rule = properties.reason ?? properties.code;
          for (const reason of rule.enum ?? [rule.const]) found.push(combination(operationOf(method.toUpperCase(), path.replace('{runId}', 'id')), status, reason));
        }
      }
    }
  }
  return found;
}
function fixtureCombinations() {
  return ['inventory.json', 'upstream/packages/engine-api/contracts/engine-run-v1-alpha2/fixtures.json'].flatMap(file => {
    const pinned = JSON.parse(read(file));
    return (pinned.nativeCases ?? pinned).filter(item => item.status >= 400)
      .map(item => combination(operationOf(item.method, item.path), item.status, item.response.reason));
  });
}
// Definition statuses are written in the pinned contract implementation. It is read, not imported:
// its parser dependency is not installed at the repository root.
function definitionOutcomes() {
  const source = read(`${contracts}/engine-definition-v1/contract.mjs`);
  const body = name => source.match(new RegExp(`export function ${name}\\([\\s\\S]*?\n}`))[0];
  const explicit = name => [...body(name).matchAll(/status: (\d+), body: refusal\('(\w+)'\)/g)].map(([, status, reason]) => [Number(status), reason]);
  // A publication maps what `compile` refuses to a status; every other reason takes the last one.
  const mapping = body('publicationOutcome').match(/status: (next\.reason ===[^,]+), body: next/)[1];
  const named = Object.fromEntries([...mapping.matchAll(/next\.reason === '(\w+)' \? (\d+)/g)].map(([, reason, status]) => [reason, Number(status)]));
  const otherwise = Number(mapping.match(/: (\d+)$/)[1]);
  const compiled = [...body('compile').matchAll(/(?:refusal\(|reason: )'(\w+)'/g)].map(match => match[1]);
  return [...[...compiled.map(reason => [named[reason] ?? otherwise, reason]), ...explicit('publicationOutcome')].map(outcome => ['publish', ...outcome]),
    ...explicit('getOutcome').map(outcome => ['get-definition', ...outcome])];
}

// The pinned run and controls schemas name no operation or status, so they are bound here, per definition.
// `Refusal` is bound by the definition contract above.
const each = (status, ...operations) => operations.map(operation => [operation, status]);
const BINDINGS = {
  Refusal: [],
  InvalidRequest: each(400, 'start', 'list', 'events', 'nodes', 'cancel', 'rerun', 'decision'),
  IdempotencyConflict: each(409, 'start'),
  StartRejection: each(422, 'start'),
  AttributesLimitExceeded: each(422, 'start'),
  DeadlineStartRejection: each(422, 'start(scheduled)'),
  RetryableUnavailable: each(503, 'start'),
  RunNotFound: each(404, 'get', 'events', 'nodes', 'cancel', 'rerun', 'decision'),
  GetUnavailable: each(503, 'get'),
  AlreadyTerminal: each(409, 'cancel'),
  RerunUnavailable: each(409, 'rerun'),
  AlreadyDecided: each(409, 'decision'),
  NotWaiting: each(409, 'decision'),
};
// Engine behaviour that no pinned artifact describes: authentication, graph values and unexpected failures.
const UNPINNED = [
  ...['get', 'list', 'events', 'nodes', 'cancel', 'rerun', 'decision', 'start', 'start(scheduled)'].map(operation => combination(operation, 401, 'identity_required')),
  combination('publish', 422, 'invalid_value'),
  combination('start', 500, 'internal_error'),
];

function expectedCombinations() {
  const fromSchemas = [...schemaReasons()].flatMap(pair => {
    const [definition, reason] = pair.split(':');
    assert.ok(BINDINGS[definition], `${definition} has no operation and status`);
    return BINDINGS[definition].map(([operation, status]) => combination(operation, status, reason));
  });
  return new Set([...fromSchemas, ...openApiCombinations(), ...fixtureCombinations(),
    ...definitionOutcomes().map(outcome => combination(...outcome)), ...UNPINNED]);
}
const keyOf = entry => combination(entry.route ? `${entry.operation}(${entry.route})` : entry.operation, entry.engineStatus, entry.reason);
function missingFrom(table) {
  const listed = new Set(table.map(keyOf));
  return [...expectedCombinations()].filter(key => !listed.has(key));
}

test('the engine error table has every operation, status and reason of the pinned artifacts', () => {
  assert.ok(schemaReasons().size >= 20, 'schema derivation found too little');
  assert.equal(openApiCombinations().length, 6);
  assert.equal(fixtureCombinations().length, 12);
  assert.deepEqual(missingFrom(ENGINE_ERRORS), []);
});

test('the definition outcomes reach every refusal of the pinned contract implementation and fixtures', () => {
  const reached = new Set(definitionOutcomes().map(([, , reason]) => reason));
  assert.deepEqual([...implementationReasons()].filter(reason => !reached.has(reason)), []);
  assert.deepEqual(definitionOutcomes().filter(([operation]) => operation === 'get-definition').map(([, status, reason]) => `${status} ${reason}`),
    ['401 identity_required', '400 invalid_request', '404 not_found']);
  const listed = new Set(ENGINE_ERRORS.map(entry => entry.reason));
  assert.ok(fixtureReasons().has('start_expired') && fixtureReasons().has('commit_not_performed'));
  assert.deepEqual([...fixtureReasons()].filter(reason => !listed.has(reason)), []);
});

test('the engine error table lists each combination once and none that is not expected', () => {
  const expected = expectedCombinations();
  const keys = ENGINE_ERRORS.map(keyOf);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(keys.filter(key => !expected.has(key)), []);
});

test('removing any single row fails the completeness check', () => {
  for (const removed of ENGINE_ERRORS) {
    assert.deepEqual(missingFrom(ENGINE_ERRORS.filter(entry => entry !== removed)), [keyOf(removed)]);
  }
});

test('the engine error table names known operations and marks only 503 retryable', () => {
  assert.deepEqual([...new Set(ENGINE_ERRORS.filter(entry => entry.falcone.notApplicable).map(entry => entry.operation))], ['get-definition']);
  assert.deepEqual([...new Set(ENGINE_ERRORS.map(entry => entry.operation))].sort(), Object.keys(ENGINE_OPERATIONS).sort());
  for (const entry of ENGINE_ERRORS.filter(entry => !entry.falcone.notApplicable)) assert.equal(entry.falcone.retryable, entry.falcone.status === 503, entry.reason);
});

// Drives one public request per operation, with the engine failing only the named upstream call.
async function driver(t, { definitionAdmission = false } = {}) {
  const h = await harness(t, {
    definition: { apiVersion: 'v1.0', nodes: [{ id: 'review', type: 'approval' }] },
    ...(definitionAdmission ? { temporalAvailable: false, cohort: () => false } : {}),
  });
  let failing;
  const upstream = call => {
    const { pathname } = new URL(call.path, 'http://engine');
    if (pathname === '/definitions') return 'publish';
    if (pathname === '/runs') return call.method === 'POST' ? 'start' : 'list';
    return { events: 'events', nodes: pathname.endsWith('/decision') ? 'decision' : 'nodes', cancel: 'cancel', rerun: 'rerun' }[pathname.split('/')[3]] ?? 'get';
  };
  h.respond(call => {
    const operation = upstream(call);
    if (failing?.operation === operation) return failing.reply;
    return {
      publish: { status: 201, body: { flowRef: flowId, compiledPlanHash: `sha256:${'b'.repeat(64)}` } },
      start: { status: 201, body: { runId, acceptance: 'accepted' } },
      get: { status: 200, body: { runId, acceptance: 'accepted', executionStatus: 'waiting', terminalOutcome: 'none' } },
      list: { status: 200, body: { runs: [{ runId }] } },
      events: { status: 200, body: { events: [], nextAfter: 0, terminal: true } },
      nodes: { status: 200, body: { runId, nodes: [] } },
    }[operation];
  });
  const started = await h.request();
  assert.equal(started.status, 201);
  const id = encodeURIComponent(started.body.executionId);
  const scheduled = { ...h.calls.find(call => call.method === 'POST' && call.path === '/runs').body, startBefore: '2027-01-01T00:00:00Z' };
  const run = {
    publish: () => h.request(),
    start: () => h.request(),
    get: () => h.request('GET', `/${id}`),
    list: () => h.request('GET', '?backend=native'),
    nodes: () => h.request('GET', `/${id}`),
    events: async () => {
      const response = await fetch(`${h.publicUrl}/v1/flows/workspaces/${identity.workspaceId}/executions/${id}/events`, { headers: { authorization: 'Bearer verified' } });
      return { status: response.status, body: await response.json() };
    },
    cancel: () => h.request('POST', `/${id}/cancellations`),
    rerun: () => h.request('POST', `/${id}/retries`),
    decision: () => h.request('POST', `/${id}/signals/review`, { approved: true }),
    scheduled: async () => {
      try { await h.native.sendStart({ identity, body: scheduled }); }
      catch (error) { return { status: error.statusCode, body: { code: error.code, message: error.message } }; }
      return { status: 201, body: {} };
    },
  };
  return {
    h,
    async answer(operation, reply, route = operation) {
      failing = { operation, reply };
      const from = h.calls.length;
      const result = await run[route]();
      assert.ok(h.calls.slice(from).some(call => upstream(call) === operation), `${operation} did not reach the engine`);
      return result;
    },
  };
}

// The public envelope: server errors other than unavailability keep the generic sentence.
function envelope(entry) {
  const { status, code, message, retryable: _retryable, ...extra } = entry.falcone;
  const generic = status >= 500 && (status !== 503 || entry.operation === 'events');
  return { status, body: { code, message: generic ? 'Internal server error' : message, ...extra } };
}

test('every listed engine error gets its listed public answer', async t => {
  const admission = await driver(t, { definitionAdmission: true });
  const lifecycle = await driver(t);
  for (const entry of ENGINE_ERRORS.filter(entry => !entry.falcone.notApplicable)) {
    const target = entry.operation === 'publish' ? admission : lifecycle;
    const body = entry.body ?? { reason: entry.reason, ...(entry.operation === 'publish' ? { node: 'review' } : {}) };
    const result = await target.answer(entry.operation, { status: entry.engineStatus, body }, entry.route);
    assert.deepEqual(result, envelope(entry), `${entry.operation} ${entry.engineStatus} ${entry.reason} ${entry.route ?? ''}`);
  }
});

test('an unknown engine reason or code is a 502 that carries no engine text', async t => {
  const sentinel = 'RAW_ENGINE_SENTINEL';
  const admission = await driver(t, { definitionAdmission: true });
  const lifecycle = await driver(t);
  const routes = [...Object.keys(ENGINE_OPERATIONS).filter(operation => operation !== 'get-definition').map(operation => [operation]), ['start', 'scheduled']];
  for (const [operation, route] of routes) {
    const target = operation === 'publish' ? admission : lifecycle;
    for (const status of [400, 401, 403, 404, 409, 422, 500, 502, 503]) {
      for (const field of ['reason', 'code']) {
        const result = await target.answer(operation, { status, body: { [field]: sentinel, message: sentinel, node: sentinel, field: sentinel, detail: sentinel } }, route);
        const label = `${operation} ${route ?? ''} ${status} ${field}`;
        assert.equal(result.status, 502, label);
        assert.equal(result.body.code, 'WORKFLOW_BACKEND_INVALID_RESPONSE', label);
        assert.equal(JSON.stringify(result.body).includes(sentinel), false, label);
        if (route !== 'scheduled') assert.deepEqual(result.body, { code: 'WORKFLOW_BACKEND_INVALID_RESPONSE', message: 'Internal server error' }, label);
      }
    }
  }
});

test('a server failure with a known reason or none stays a retryable 503 without engine text', async t => {
  const admission = await driver(t, { definitionAdmission: true });
  const lifecycle = await driver(t);
  for (const operation of Object.keys(ENGINE_OPERATIONS).filter(operation => operation !== 'get-definition')) {
    const target = operation === 'publish' ? admission : lifecycle;
    const expected = envelope({ operation, falcone: { status: 503, code: 'WORKFLOW_BACKEND_UNAVAILABLE', message: 'Recorded workflow backend is temporarily unavailable.' } });
    for (const status of [500, 502, 503]) {
      for (const body of [{ message: 'RAW_ENGINE_SENTINEL' }, { reason: 'internal_error', message: 'RAW_ENGINE_SENTINEL' }]) {
        assert.deepEqual(await target.answer(operation, { status, body }), expected, `${operation} ${status} ${body.reason ?? 'unnamed'}`);
      }
    }
  }
});
