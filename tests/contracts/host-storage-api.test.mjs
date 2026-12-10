import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const document = readFileSync(new URL('../../docs/contracts/host-storage-api.md', import.meta.url), 'utf8');
const operations = [
  'object-upload', 'object-download', 'multipart-initiate', 'multipart-upload-part',
  'multipart-complete', 'multipart-abort', 'signed-url-issue', 'checksum-verify',
  'artifact-fetch-by-digest', 'payload-reference', 'checkpoint-read', 'checkpoint-write',
];
const subsections = ['Request', 'Response', 'Errors', 'Limits', 'Timeout', 'Cancellation'];
const denialConditions = ['not-found', 'guessed key', 'traversal', 'encoded separator', 'out-of-prefix signed-URL'];
const otherCodes = new Map([
  ['missing grant', 'missing-grant'], ['size limit', 'size-limit'],
  ['deadline', 'deadline'], ['cancelled', 'cancelled'],
]);
const retentionClasses = [
  'workflow-pinned-artifact', 'rollback-protected-artifact', 'live-payload-result',
  'resumable-checkpoint', 'trusted-cache', 'catalog-base',
];

function parseSections(text, level) {
  const [intro, ...parts] = text.split(new RegExp(`^${'#'.repeat(level)} (.+)$`, 'm'));
  const sections = new Map();
  for (let index = 0; index < parts.length; index += 2) {
    const heading = parts[index];
    const body = parts[index + 1].trim();
    assert.ok(!sections.has(heading), `Duplicate section: ${heading}`);
    assert.ok(body, `Empty section: ${heading}`);
    sections.set(heading, body);
  }
  return { intro, sections };
}

function tableRows(text, headers) {
  const rows = text.split('\n').filter((line) => /^\s*\|/.test(line));
  const [header, separator, ...entries] = rows.map((line) =>
    line.trim().slice(1, -1).split('|').map((cell) => cell.trim()));
  assert.deepEqual(header, headers);
  assert.deepEqual(separator, ['---', '---']);
  const table = new Map();
  for (const cells of entries) {
    assert.equal(cells.length, 2, 'Expected two cells per table row');
    const [label, value] = cells.map((cell) => cell.replace(/^`([^`]+)`$/, '$1'));
    assert.ok(label && value && !table.has(label), `Empty or duplicate table row: ${label}`);
    table.set(label, value);
  }
  return table;
}

function validateContract(text) {
  const { intro, sections } = parseSections(text, 2);
  const metadata = intro.split('\n').map((line) => line.trim());
  assert.deepEqual(metadata.filter((line) => line.startsWith('Contract ID:')),
    ['Contract ID: `ctr-host-storage-api`'], 'Contract ID');
  assert.deepEqual(metadata.filter((line) => line.startsWith('Version:')), ['Version: `1`'], 'Contract version');
  assert.deepEqual([...sections.keys()].sort(), [
    'Capability grants', 'Deadlines and cancellation', 'Errors', 'Operations',
    'Retention classes', 'Signed URL constraints', 'Transport and scope',
  ], 'Contract sections');

  const transport = sections.get('Transport and scope');
  assert.match(transport, /^Transport: in-cluster HTTP only\.$/m, 'HTTP transport');
  assert.match(transport, /Each call carries either an execution credential presented by the worker host layer or the trusted OCI shim's capability proxy, or a build credential presented by the trusted compiler\./, 'Credential presenters');
  assert.match(transport, /The same operation set applies to Wasm and OCI\./, 'Shared operation set');
  assert.match(transport, /Tenant, workspace, and key prefix are derived only from the verified credential\./, 'Credential-only scope');
  assert.match(transport, /Audited decisions record `runtime_mode` from the verified credential\./, 'Audit runtime mode');
  assert.match(transport, /Unknown request fields are rejected\./, 'Closed request fields');

  const grants = sections.get('Capability grants');
  assert.deepEqual(tableRows(grants, ['Operation', 'Required capability grant']),
    new Map(operations.map((operation) => [operation, `storage.${operation}`])), 'Grant rows');
  assert.match(grants, /Grants are checked before any backend call\./, 'Grant check ordering');
  assert.match(grants, /A missing required grant returns `missing-grant`\./, 'Missing grant response');

  const errors = sections.get('Errors');
  assert.deepEqual(tableRows(errors, ['Condition', 'Code']), new Map([
    ...denialConditions.map((condition) => [condition, 'denied']),
    ...otherCodes,
  ]), 'Uniform denial and distinct error codes');
  assert.match(errors, /Every `denied` response is audited and has the same caller-visible shape and HTTP status/, 'Audited denial');

  const cancellation = sections.get('Deadlines and cancellation');
  assert.match(cancellation, /Each operation has a host-call deadline capped by the verified execution or build deadline and credential expiry\./, 'Host-call deadline');
  assert.match(cancellation, /In-flight calls abort within [1-9]\d* ms of cancellation or deadline expiry\./, 'Numeric abort bound');
  assert.match(cancellation, /Writes report exactly one disposition: `committed`, `not-committed`, or `uncertain`\./, 'Write dispositions');
  assert.match(cancellation, /A cancelled multipart upload is aborted and staged parts are discarded\./, 'Multipart abort');
  assert.match(cancellation, /No partial checkpoint is ever exposed\./, 'Atomic checkpoint visibility');

  const signedUrls = sections.get('Signed URL constraints');
  assert.match(signedUrls, /^Maximum signed URL lifetime: [1-9]\d* seconds\.$/m, 'Numeric signed URL lifetime');
  assert.match(signedUrls, /Signed URLs bind scope, operation, key, and checksum\./, 'Signed URL bindings');

  const retention = tableRows(sections.get('Retention classes'), ['Class', 'Retained while']);
  assert.deepEqual([...retention.keys()].sort(), [...retentionClasses].sort(), 'Retention classes');
  assert.equal(retention.get('catalog-base'), 'Any catalog entry or revision references the digest.', 'Catalog base protection');

  const { sections: operationSections } = parseSections(sections.get('Operations'), 3);
  assert.deepEqual([...operationSections.keys()].sort(), [...operations].sort(), 'Operation set');
  for (const [operation, body] of operationSections) {
    const { sections: parts } = parseSections(body, 4);
    assert.deepEqual([...parts.keys()].sort(), [...subsections].sort(), `${operation} subsections`);
    const request = parts.get('Request');
    assert.ok(request.split('\n').every((line) => /^\|.*\|$/.test(line)),
      `${operation} Request must contain only the field table`);
    const fields = tableRows(request, ['Field', 'Meaning']);
    assert.ok(fields.size > 0, `${operation} request fields`);
    for (const field of fields.keys()) {
      assert.doesNotMatch(field,
        /tenant|workspace|bucket|prefix/i, `${operation} caller-supplied scope field: ${field}`);
    }
    const limits = parts.get('Limits');
    assert.match(limits, /^Maximum buffered host bytes: [1-9]\d* bytes\.$/m, `${operation} numeric buffer bound`);
    assert.match(limits, /Request or response data beyond this bound is streamed, never buffered\./, `${operation} streaming`);
    assert.match(parts.get('Errors'), /The common error codes apply\./, `${operation} common errors`);
    assert.match(parts.get('Timeout'), /The host-call deadline applies\./, `${operation} deadline`);
    assert.match(parts.get('Cancellation'), /The common abort bound applies\./, `${operation} abort bound`);
  }
}

function changeOperation(text, operation, change) {
  const start = text.indexOf(`\n### ${operation}\n`);
  assert.ok(start >= 0, `Fixture operation exists: ${operation}`);
  const boundary = text.indexOf('\n### ', start + 1);
  const end = boundary < 0 ? text.length : boundary;
  return text.slice(0, start) + change(text.slice(start, end)) + text.slice(end);
}

const fixtures = [
  [/Contract version/, (text) => text.replace(/^Version: .*\n/m, '')],
  [/Operation set/, (text) => changeOperation(text, 'object-download', () => '')],
  [/checkpoint-write subsections/, (text) => changeOperation(text, 'checkpoint-write',
    (body) => body.replace(/#### Timeout\n[\s\S]*?(?=#### Cancellation)/, ''))],
  [/multipart-upload-part subsections/, (text) => changeOperation(text, 'multipart-upload-part',
    (body) => body.replace(/#### Cancellation\n[\s\S]*/, ''))],
  [/Grant rows/, (text) => text.replace(/^\| `checkpoint-write` .*\n/m, '')],
  [/Grant check ordering/, (text) => text.replace('Grants are checked before any backend call. ', '')],
  [/Credential-only scope/, (text) => text.replace('derived only from the verified credential', 'derived from the request')],
  [/object-download caller-supplied scope field/, (text) => changeOperation(text, 'object-download',
    (body) => body.replace('\n\n#### Response', '\n| `tenant_id` | Caller tenant. |\n\n#### Response'))],
  [/Uniform denial/, (text) => text.replace('not-found | `denied`', 'not-found | `not-found`')],
  [/distinct error codes/, (text) => text.replace('cancelled | `cancelled`', 'cancelled | `deadline`')],
  [/Audited denial/, (text) => text.replace('is audited and has', 'has')],
  [/Write dispositions/, (text) => text.replace(', or `uncertain`', '')],
  [/Numeric abort bound/, (text) => text.replace(/\d+ ms of cancellation/, 'a reasonable time after cancellation')],
  [/Multipart abort/, (text) => text.replace('A cancelled multipart upload is aborted and staged parts are discarded. ', '')],
  [/Atomic checkpoint visibility/, (text) => text.replace('No partial checkpoint is ever exposed. ', '')],
  [/Numeric signed URL lifetime/, (text) => text.replace(/^Maximum signed URL lifetime: .*\n/m, '')],
  [/Signed URL bindings/, (text) => text.replace('operation, key, and checksum', 'operation and key')],
  [/Retention classes/, (text) => text.replace(/^\| `resumable-checkpoint` .*\n/m, '')],
  [/Retention classes/, (text) => text.replace(/^\| `catalog-base` .*\n/m, '')],
  [/Catalog base protection/, (text) => text.replace('Any catalog entry or revision', 'Any catalog entry')],
  [/Credential presenters/, (text) => text.replace(", or a build credential presented by the trusted compiler", '')],
  [/Credential presenters/, (text) => text.replace(" or the trusted OCI shim's capability proxy", '')],
  [/HTTP transport/, (text) => text.replace('in-cluster HTTP only', 'HTTP and gRPC')],
  [/Audit runtime mode/, (text) => text.replace('Audited decisions record `runtime_mode` from the verified credential.', '')],
  [/Shared operation set/, (text) => text.replace('The same operation set applies to Wasm and OCI.', '')],
  [/object-upload numeric buffer bound/, (text) => changeOperation(text, 'object-upload',
    (body) => body.replace(/Maximum buffered host bytes: .*\n/, ''))],
];

test('the canonical host storage API document satisfies v1', () => validateContract(document));

for (const [error, mutate] of fixtures) {
  test(`rejects a host storage API fixture that violates ${error.source}`, () => {
    const fixture = mutate(document);
    assert.notEqual(fixture, document, 'Fixture must change the canonical document');
    assert.throws(() => validateContract(fixture), error);
  });
}

for (const operation of operations) {
  test(`rejects a nonnumeric buffer bound for ${operation}`, () => {
    const fixture = changeOperation(document, operation, (body) =>
      body.replace(/Maximum buffered host bytes: \d+/, 'Maximum buffered host bytes: unlimited'));
    assert.throws(() => validateContract(fixture), new RegExp(`${operation} numeric buffer bound`));
  });

  test(`rejects a missing streaming rule for ${operation}`, () => {
    const fixture = changeOperation(document, operation, (body) =>
      body.replace('Request or response data beyond this bound is streamed, never buffered.', ''));
    assert.throws(() => validateContract(fixture), new RegExp(`${operation} streaming`));
  });
}
