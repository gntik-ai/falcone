import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const inventoryPath = 'docs/serverless/contract-inventory.json';
const columns = ['contract_id', 'endpoint', 'transport', 'authentication', 'behaviors', 'inventory_ref'];
const exclusions = ['tenant-supplied-mcp-server-images', 'speculative-transports', 'websocket-only-endpoints'];

function validate(inventoryBytes, document) {
  const inventory = JSON.parse(inventoryBytes);
  assert.ok(inventory && Array.isArray(inventory.contracts), 'Inventory requires contracts array');
  const ids = new Set();
  for (const record of inventory.contracts) {
    assert.ok(record && typeof record === 'object', 'Invalid record');
    for (const field of ['contract_id', 'protocol', 'status', 'endpoint', 'transport', 'authentication']) {
      assert.equal(typeof record[field], 'string', `Missing string ${field}`);
    }
    assert.ok(record.contract_id.length > 0 && !ids.has(record.contract_id), 'Invalid or duplicate contract_id');
    ids.add(record.contract_id);
    assert.ok(['observed', 'source-defined', 'proposed'].includes(record.status), 'Invalid record status');
    assert.ok(Array.isArray(record.behaviors) && record.behaviors.every(value => typeof value === 'string'), 'Invalid behaviors');
  }
  const headings = [...document.matchAll(/^#{1,6} (.+)$/gm)];
  assert.deepEqual(headings.map(match => match[1]), ['Source', 'Status', 'Inventoried MCP contracts', 'Exclusions']);
  const sections = headings.map((match, index) => document.slice(match.index + match[0].length, headings[index + 1]?.index ?? document.length).trim());
  const digest = createHash('sha256').update(inventoryBytes).digest('hex');
  assert.equal(sections[0], `\`${inventoryPath}\`\n\nSHA256: \`${digest}\``);
  const status = sections[1].split('\n')[0];
  assert.ok(['found', 'none-found'].includes(status), 'Invalid document status');
  const lines = sections[2].split('\n');
  // Escaped pipes and newlines preserve field values within Markdown table cells.
  const cells = line => {
    assert.ok(line.startsWith('| ') && line.endsWith(' |'), 'Invalid table row');
    return line.slice(2, -2).split(' | ');
  };
  assert.deepEqual(cells(lines[0]), columns);
  assert.deepEqual(cells(lines[1]), columns.map(() => '---'));
  const selected = inventory.contracts.filter(record => record.protocol === 'mcp' && record.status === 'observed')
    .sort((a, b) => a.contract_id < b.contract_id ? -1 : a.contract_id > b.contract_id ? 1 : 0);
  const escape = value => value.replaceAll('&', '&amp;').replaceAll('|', '&#124;').replaceAll('\n', '&#10;').replaceAll('\r', '&#13;');
  const expected = selected.map(record => columns.map(field => escape(field === 'inventory_ref'
    ? `${inventoryPath}#${record.contract_id}` : field === 'behaviors' ? record.behaviors.join('; ') : record[field])));
  assert.deepEqual(lines.slice(2).map(cells), expected, 'Contract rows must match observed MCP records in order');
  assert.equal(status, selected.length ? 'found' : 'none-found', 'Status must match rows');
  assert.deepEqual(sections[3].split('\n'), exclusions.map(value => `- ${value}`));
}

test('real MCP inventory document matches the read-only contract inventory', () => {
  validate(readFileSync(new URL(`../../../${inventoryPath}`, import.meta.url)),
    readFileSync(new URL('../../../docs/serverless/mcp-inventory.md', import.meta.url), 'utf8'));
});

const fixtures = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
for (const fixture of fixtures) {
  test(`MCP inventory fixture: ${fixture.name}`, () => {
    const check = () => validate(fixture.inventory, fixture.document);
    if (fixture.valid) assert.doesNotThrow(check);
    else assert.throws(check, undefined, fixture.name);
  });
}
