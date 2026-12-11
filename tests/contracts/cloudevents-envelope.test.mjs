import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const schema = JSON.parse(read('../../docs/contracts/cloudevents-envelope.schema.json'));
const markdown = read('../../docs/contracts/cloudevents-envelope.md');
const fixture = (name) => JSON.parse(read(`./cloudevents-envelope/${name}.json`));
// Independent expectations: neither contract supplies these mappings.
const expected = {
  kafka: { source: '^kafka://[^/]+$', subject: '^topics/[^/]+/partitions/[0-9]+/offsets/[0-9]+$', ownership: ['clusterid', 'topic'] },
  storage: { source: '^storage://[^/]+$', subject: '^objects/.+$', ownership: ['bucketid'] },
  webhook: { source: '^webhook://[^/]+$', subject: '^requests/[^/]+$', ownership: ['webhookid'] },
  schedule: { source: '^schedule://[^/]+$', subject: '^ticks/[^/]+$', ownership: ['scheduleid'] },
};
const supported = new Set(['$schema', 'title', 'type', 'required', 'properties', 'allOf', 'if', 'then', 'const', 'enum', 'pattern', 'minLength', 'minimum', 'x-falcone-scope-source']);
function checkKeywords(node) {
  for (const [key, value] of Object.entries(node)) {
    assert.ok(supported.has(key), `Unsupported schema keyword: ${key}`);
    if (key === 'properties') Object.values(value).forEach(checkKeywords);
    if (key === 'allOf') value.forEach(checkKeywords);
    if (key === 'if' || key === 'then') checkKeywords(value);
  }
}
function validate(contract, value) {
  checkKeywords(contract); // Inspect even branches not selected by this instance.
  const errors = [];
  function visit(node, item, path) {
    if (node.type) {
      const valid = node.type === 'object' ? item !== null && typeof item === 'object' && !Array.isArray(item)
        : node.type === 'integer' ? Number.isInteger(item) : node.type === 'string' && typeof item === 'string';
      if (!valid) errors.push(`${path}: type ${node.type}`);
    }
    if ('const' in node && item !== node.const) errors.push(`${path}: const`);
    if (node.enum && !node.enum.includes(item)) errors.push(`${path}: enum`);
    if (typeof item === 'string') {
      if (node.pattern && !new RegExp(node.pattern).test(item)) errors.push(`${path}: pattern`);
      if (node.minLength !== undefined && [...item].length < node.minLength) errors.push(`${path}: minLength`);
    }
    if (typeof item === 'number' && node.minimum !== undefined && item < node.minimum) errors.push(`${path}: minimum`);
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      for (const key of node.required ?? []) if (!Object.hasOwn(item, key)) errors.push(`${path}.${key}: required`);
      for (const [key, child] of Object.entries(node.properties ?? {})) if (Object.hasOwn(item, key)) visit(child, item[key], `${path}.${key}`);
    }
    for (const child of node.allOf ?? []) visit(child, item, path);
    if (node.if) {
      const start = errors.length;
      visit(node.if, item, path);
      const matches = errors.length === start;
      errors.splice(start);
      if (matches && node.then) visit(node.then, item, path);
    }
  }
  visit(contract, value, '$');
  return errors;
}
function checkMapping(contract) {
  assert.equal(contract.allOf.length, 4);
  assert.deepEqual(contract.properties.type.enum, Object.keys(expected));
  for (const [kind, mapping] of Object.entries(expected)) {
    const branches = contract.allOf.filter((entry) => entry.if.properties.type.const === kind);
    assert.equal(branches.length, 1);
    const branch = branches[0];
    assert.deepEqual(branch.if.required, ['type']);
    assert.deepEqual(branch.then.properties.source, { pattern: mapping.source });
    assert.deepEqual(branch.then.properties.subject, { pattern: mapping.subject });
    assert.deepEqual(branch.then.required, mapping.ownership);
    for (const field of mapping.ownership) assert.deepEqual(branch.then.properties[field], { type: 'string', minLength: 1 });
  }
}

test('canonical envelopes validate and all ownership fields are mandatory', () => {
  for (const [kind, mapping] of Object.entries(expected)) {
    assert.deepEqual(validate(schema, fixture(kind)), []);
    for (const field of mapping.ownership) {
      const copy = fixture(kind);
      delete copy[field];
      assert.ok(validate(schema, copy).some((error) => error.includes(`.${field}: required`)));
    }
    for (const field of ['source', 'subject']) {
      const copy = fixture(kind);
      copy[field] = 'invalid';
      assert.ok(validate(schema, copy).some((error) => error.includes(`.${field}: pattern`)));
    }
  }
});

test('scope omissions collect both errors and version 2 is rejected', () => {
  const errors = validate(schema, fixture('missing-scope'));
  for (const field of ['tenantid', 'workspaceid']) assert.ok(errors.some((error) => error.includes(`.${field}: required`)));
  assert.ok(validate(schema, { ...fixture('kafka'), envelopeversion: '2' }).length > 0);
  for (const field of ['specversion', 'id', 'source', 'type', 'subject', 'time', 'datacontenttype', 'envelopeversion', 'tenantid', 'workspaceid', 'triggerid', 'deliveryid', 'idempotencykey', 'attempt', 'orderingkey']) {
    assert.ok(schema.required.includes(field), `Required attribute: ${field}`);
  }
});

test('schema and markdown match independent source mappings; removed constraints fail', () => {
  checkMapping(schema);
  const section = markdown.split('## Source types\n')[1].split('\n## ')[0];
  const rows = section.split('\n').filter((line) => line.startsWith('|')).slice(2);
  assert.deepEqual(rows.map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim().replaceAll('`', ''))),
    Object.entries(expected).map(([kind, mapping]) => [kind, mapping.source, mapping.subject, mapping.ownership.join(', ')]));
  for (const kind of Object.keys(expected)) {
    for (const field of ['source', 'subject']) {
      const copy = structuredClone(schema);
      delete copy.allOf.find((entry) => entry.if.properties.type.const === kind).then.properties[field];
      assert.throws(() => checkMapping(copy));
    }
  }
});

test('scope rules and delivery promises remain explicit', () => {
  const scope = markdown.split('## Scope derivation\n')[1].split('\n## ')[0];
  const rules = scope.split('\n').filter((line) => /^\d+\./.test(line));
  for (const [index, phrases] of [
    ['SCOPE-1', 'MUST', 'tenantid', 'workspaceid', "trigger's verified source binding"],
    ['SCOPE-2', 'MUST', 'overwrite', 'tenantid', 'workspaceid'],
    ['SCOPE-3', 'MUST NOT', 'data', 'headers', 'scope'],
  ].entries()) for (const phrase of phrases) assert.ok(rules[index]?.includes(phrase), phrase);
  for (const field of ['tenantid', 'workspaceid']) assert.equal(schema.properties[field]['x-falcone-scope-source'], 'trigger-binding');
  const delivery = markdown.split('## Delivery semantics\n')[1];
  for (const phrase of ['at-least-once', 'deliveryid', 'idempotencykey', 'orderingkey', 'increasing attempt', 'reorder', 'strict ordering']) assert.ok(delivery.includes(phrase), phrase);
  for (const sentence of markdown.split(/[.!?\n]/)) {
    if (/exactly-once/i.test(sentence)) assert.match(sentence, /\b(no|not|never)\b.*exactly-once/i);
  }
});

test('unsupported keywords fail even inside an inactive conditional', () => {
  const copy = structuredClone(schema);
  copy.allOf[3].then.properties.scheduleid.format = 'uuid';
  assert.throws(() => validate(copy, fixture('kafka')), /Unsupported schema keyword: format/);
});
