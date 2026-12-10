import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const document = readFileSync(new URL('../../docs/contracts/telemetry-context.md', import.meta.url), 'utf8');
const propagation = [
  ['gateway', 'restart', 'link', 'none', 'external W3C context'],
  ['admission', 'honour', 'none', 'gateway', 'none'],
  ['event dispatch', 'restart', 'link', 'none', 'producer span in the verified envelope'],
  ['dispatch', 'honour', 'none', 'admission, event dispatch, workflow worker', 'none'],
  ['worker', 'honour', 'none', 'dispatch', 'none'],
  ['host call', 'honour', 'none', 'worker', 'none'],
  ['workflow worker', 'honour', 'none', 'gateway, host call', 'none']
];
const paths = [
  ['HTTP', 'gateway > admission > dispatch > worker > host call'],
  ['Temporal', 'workflow worker > dispatch > worker > host call'],
  ['Event', 'event dispatch > dispatch > worker > host call']
];
const fields = [
  'tenant_id', 'workspace_id', 'function', 'revision', 'activation_id', 'invocation_key',
  'attempt_id', 'workflow_id', 'run_id', 'activity_id', 'trace_id', 'span_id'
];
const intake = [
  ['worker', 'per-attempt execution credential (ctr-execution-credential)', 'Only the verified per-attempt execution credential.'],
  ['internal writer', 'platform service identity (ctr-platform-service-identity)', 'Only the verified platform service identity, with acceptance limited to its allowed tenant set.'],
  ['gateway OTLP receiver', 'gateway service identity', 'Only the Falcone-written admission record for the invocation, looked up by trace id. Drop telemetry if no record exists.']
];

function table(section, columns) {
  const [header, separator, ...rows] = section.split('\n').filter((line) => line.startsWith('|'));
  const formatRow = (cells) => `| ${cells.join(' | ')} |`;
  assert.equal(header, formatRow(columns), 'table header');
  assert.equal(separator, formatRow(columns.map(() => '---')), 'table separator');
  return rows.map((row) => {
    assert.ok(row.endsWith('|'), 'table row delimiter');
    const cells = row.split('|').slice(1, -1).map((cell) => cell.trim());
    assert.equal(cells.length, columns.length, 'table row width');
    return cells;
  });
}

function validateTelemetryContext(markdown) {
  const [header, ...parts] = markdown.split(/^## /m);
  assert.match(header, /^# ctr-telemetry-context\n\nVersion: v1\n\s*$/);
  const sections = new Map(parts.map((part) => {
    const end = part.indexOf('\n');
    return [part.slice(0, end), part.slice(end + 1)];
  }));
  const headings = ['Propagation', 'Paths', 'Log fields', 'Redaction', 'Intake', 'Retrieval', 'Destinations'];
  assert.equal(parts.length, headings.length, 'section count');
  assert.deepEqual([...sections.keys()], headings, 'section headings');

  const rows = table(sections.get('Propagation'), ['Boundary', 'Mode', 'Link', 'Permitted parents', 'Link target', 'Rationale']);
  const parents = new Map();
  const reachable = new Set();
  for (const [boundary, mode, link, parentList, , rationale] of rows) {
    assert.ok(rationale, `missing rationale for ${boundary}`);
    if (mode === 'restart') {
      assert.equal(link, 'link', `restart requires link for ${boundary}`);
      assert.equal(parentList, 'none', `restart has a parent for ${boundary}`);
      reachable.add(boundary);
    }
    parents.set(boundary, parentList === 'none' ? [] : parentList.split(', '));
    if (boundary === 'workflow worker') {
      assert.match(rationale, /Falcone-set Temporal headers/);
      assert.match(rationale, /A start outside the gateway or host-call path \(schedule, timer, operator action\) begins a new trace root with no parent and no link\. Its admission record supplies the scope\./);
    }
  }

  // A host call can start a workflow. Follow parent edges toward a root
  // without treating that permitted loop as a rootless component.
  for (let pass = 0; pass < rows.length; pass += 1) {
    for (const [boundary, permitted] of parents) {
      if (permitted.some((parent) => reachable.has(parent))) {
        reachable.add(boundary);
      }
    }
  }
  assert.equal(reachable.size, parents.size, 'every boundary must reach a root');

  const pathRows = table(sections.get('Paths'), ['Trigger', 'Path']);
  assert.deepEqual(pathRows, paths, 'canonical paths');
  for (const [trigger, path] of pathRows) {
    const boundaries = path.split(' > ');
    for (let index = 1; index < boundaries.length; index += 1) {
      const [parent, child] = boundaries.slice(index - 1, index + 1);
      assert.ok(parents.get(child).includes(parent), `${trigger} edge ${parent} > ${child}`);
    }
  }

  assert.deepEqual(rows.map((row) => row.slice(0, 5)), propagation, 'canonical propagation');

  assert.deepEqual(table(sections.get('Log fields'), ['Field', 'Source']), fields.map((field, index) => [
    field, index < 2 ? 'verified identity' : 'verified invocation context'
  ]), 'canonical log fields');

  const redaction = sections.get('Redaction');
  assert.match(redaction, /^Deny list: tokens, Authorization, cookies, execution credentials, build credentials, secret values, bodies\.$/m);
  assert.match(redaction, /on intake write and\s+re-apply both on retrieval read\. The deny list takes precedence\./);
  const allowList = table(redaction, ['Boundary', 'Allowed keys']);
  assert.deepEqual(allowList.map(([boundary]) => boundary), propagation.map(([boundary]) => boundary), 'allow-list boundaries');
  for (const [boundary, list] of allowList) {
    for (const key of list.split(', ')) {
      assert.doesNotMatch(key, /authorization|token|secret|password|cookie|bod(?:y|ies)/i, `sensitive allow-list key at ${boundary}`);
      assert.ok(fields.includes(key), `unverified allow-list key at ${boundary}`);
    }
  }

  const intakeSection = sections.get('Intake');
  assert.deepEqual(table(intakeSection, ['Input', 'Authentication', 'Scope source']), intake, 'canonical intake');
  assert.match(intakeSection, /Reject missing, invalid or none authentication\./);
  assert.match(intakeSection, /Span attributes, resource attributes and all other payload fields\s+are forbidden scope sources\./);
  assert.match(intakeSection, /^- The worker completes its final flush before returning the result\.$/m);
  assert.match(intakeSection, /^- Acknowledge batches only after they are durable\.$/m);
  assert.match(intakeSection, /^- Store by tenant, workspace and activation in PostgreSQL, with overflow to SeaweedFS\.$/m);

  const retrieval = sections.get('Retrieval');
  assert.deepEqual(table(retrieval, ['Query', 'Scope and lookup']), [
    ['log', 'Verified tenant and authorized workspace.'],
    ['result', 'Verified tenant and authorized workspace.'],
    ['trace', 'Verified tenant and authorized workspace. Lookup by activation only. Reject caller-supplied trace and span identifiers as lookup keys.']
  ], 'canonical retrieval');
  assert.match(retrieval, /Reject cross-tenant queries\. Queries for sibling workspaces in the verified\s+tenant require explicit authorization for the sibling workspace\./);

  assert.deepEqual(table(sections.get('Destinations'), ['Setting', 'Policy']), [
    ['Export destination', 'intake only'],
    ['Ambient OTEL_*', 'ignore'],
    ['Tenant data on stdout', 'forbidden'],
    ['Forwarding default', 'none']
  ], 'canonical destinations');
}

function replace(text, original, replacement) {
  assert.ok(text.includes(original), `fixture source missing: ${original}`);
  const changed = text.replace(original, replacement);
  assert.notEqual(changed, text, 'fixture must change the document');
  return changed;
}

function editRow(text, columns, edit) {
  const prefix = `| ${columns.join(' | ')} | `;
  const line = text.split('\n').find((candidate) => candidate.startsWith(prefix));
  assert.ok(line, `fixture row missing: ${columns.join(', ')}`);
  const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
  const edited = edit(cells);
  return edited ? replace(text, line, `| ${edited.join(' | ')} |`) : replace(text, `${line}\n`, '');
}

test('ctr-telemetry-context v1 accepts the canonical document', () => {
  validateTelemetryContext(document);
});

const fixtures = [
  ['missing version', (text) => replace(text, 'Version: v1\n', '')],
  ['gateway honours caller context', (text) => replace(text, '| gateway | restart |', '| gateway | honour |')],
  ['gateway has no link', (text) => replace(text, '| gateway | restart | link |', '| gateway | restart | none |')],
  ['workflow worker is missing', (text) => editRow(text, ['workflow worker', 'honour'], () => null)],
  ['honour rationale is empty', (text) => editRow(text, ['admission', 'honour'], (row) => [...row.slice(0, 5), ''])],
  ['admission parents include dispatch', (text) => replace(text, '| admission | honour | none | gateway |', '| admission | honour | none | gateway, dispatch |')],
  ['worker parent is guest', (text) => replace(text, '| worker | honour | none | dispatch |', '| worker | honour | none | guest |')],
  ['admission and dispatch form a rootless cycle', (text) => {
    const cycle = replace(text, '| admission | honour | none | gateway |', '| admission | honour | none | dispatch |');
    return replace(cycle, '| dispatch | honour | none | admission, event dispatch, workflow worker |', '| dispatch | honour | none | admission |');
  }],
  ['dispatch drops its workflow worker parent', (text) => replace(text, 'admission, event dispatch, workflow worker |', 'admission, event dispatch |')],
  ['Temporal path is missing', (text) => editRow(text, ['Temporal'], () => null)],
  ['workspace_id is missing', (text) => editRow(text, ['workspace_id'], () => null)],
  ['a log field comes from payload', (text) => replace(text, '| function | verified invocation context |', '| function | payload |')],
  ['a log field comes from the guest', (text) => replace(text, '| span_id | verified invocation context |', '| span_id | guest |')],
  ['gateway scope bypasses admission lookup', (text) => replace(text, intake[2][2], 'Only the verified gateway identity.')],
  ['gateway admission lookup omits the trace id', (text) => replace(text, ', looked up by trace id', '')],
  ['internal writer tenant check is missing', (text) => replace(text, ', with acceptance limited to its allowed tenant set', '')],
  ['durability before acknowledgement is missing', (text) => replace(text, '- Acknowledge batches only after they are durable.\n', '')],
  ['body redaction is missing', (text) => replace(text, 'secret values, bodies.', 'secret values.')],
  ['the allow-list permits a request body', (text) => replace(text, '| gateway | tenant_id, workspace_id, trace_id, span_id |', '| gateway | tenant_id, workspace_id, trace_id, span_id, http.request.body |')],
  ['result query rule is missing', (text) => editRow(text, ['result'], () => null)],
  ['trace lookup accepts caller trace id', (text) => replace(text, 'Lookup by activation only. Reject caller-supplied trace and span identifiers as lookup keys.', 'Lookup by activation or caller trace id.')],
  ['a second export destination is listed', (text) => replace(text, '| Export destination | intake only |', '| Export destination | intake only |\n| Export destination | external collector |')]
];

for (const [boundary, mode] of propagation) {
  fixtures.push([`${boundary} restarts without a link`, (text) => editRow(text, [boundary, mode], (row) => {
    row[1] = 'restart';
    row[2] = 'none';
    return row;
  })]);
}

const untrustedScopes = ['span attribute', 'resource attribute', 'body field'];
for (const [index, [input, auth, scope]] of intake.entries()) {
  fixtures.push(
    [`${input} authentication is missing`, (text) => replace(text, `| ${input} | ${auth} | ${scope} |`, `| ${input} | ${scope} |`)],
    [`${input} authentication is none`, (text) => replace(text, `| ${input} | ${auth} |`, `| ${input} | none |`)],
    [`${input} takes scope from a ${untrustedScopes[index]}`, (text) => replace(text, scope, `From a ${untrustedScopes[index]}.`)]
  );
}

for (const [name, mutate] of fixtures) {
  test(`ctr-telemetry-context v1 rejects a document where ${name}`, () => {
    const fixture = mutate(document);
    assert.throws(() => validateTelemetryContext(fixture), { code: 'ERR_ASSERTION' });
  });
}
