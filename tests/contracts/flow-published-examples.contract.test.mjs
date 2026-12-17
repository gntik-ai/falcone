import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import Ajv from 'ajv';
import { listTaskTypes, dispatchTask } from '../../apps/workflow-worker/src/activities/catalog.mjs';
import { mintExecutionToken } from '../../apps/workflow-worker/src/activities/execution-token.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addFormat('uri', (value) => { try { return Boolean(new URL(value).protocol); } catch { return false; } });
const contracts = new Map(listTaskTypes().map(({ name, inputSchema }) => [name, ajv.compile(inputSchema)]));
const flowSchema = ajv.compile(JSON.parse(readFileSync(resolve(root, 'packages/internal-contracts/src/flow-definition.json'), 'utf8')));

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? files(path) : /\.(md|ya?ml)$/.test(path) ? [path] : [];
  });
}

const examples = files(resolve(root, 'docs-site')).flatMap((path) => {
  const source = readFileSync(path, 'utf8');
  const blocks = /\.md$/.test(path)
    ? [...source.matchAll(/^```ya?ml[^\n]*\n([\s\S]*?)^```/gm)].map((match) => ({ yaml: match[1], line: source.slice(0, match.index).split('\n').length }))
    : [{ yaml: source, line: 1 }];
  return blocks.filter(({ yaml }) => /\btaskType\s*:/.test(yaml)).map(({ yaml, line }) => ({ location: `${relative(root, path)}:${line}`, document: parse(yaml) }));
});

function tasks(value) {
  if (!value || typeof value !== 'object') return [];
  if (value.type === 'task' && value.taskType) return [value];
  return Object.values(value).flatMap(tasks);
}

function violations(node) {
  const errors = [];
  for (const field of ['params', 'parameters']) {
    if (Object.hasOwn(node, field)) errors.push(`${field}: obsolete task field; use input`);
  }
  const validate = contracts.get(node.taskType);
  if (!validate) return [...errors, `taskType: unknown task type ${node.taskType}`];
  if (!validate(node.input ?? {})) {
    for (const error of validate.errors) {
      errors.push(`input${error.instancePath}/${error.params.missingProperty ?? error.params.additionalProperty ?? ''}: ${error.message}`);
    }
  }
  return errors;
}

const taskExamples = examples.filter(({ document }) => tasks(document).length);
assert.ok(taskExamples.length > 0, 'published first-party task examples must be discovered');
for (const { location, document } of taskExamples) {
  test(`published Flow contract: ${location}`, () => {
    for (const node of tasks(document)) {
      assert.deepEqual(violations(node), [], `${location}: task ${node.id} (${node.taskType}): ${violations(node).join('; ')}`);
    }
    if (document.apiVersion) assert.ok(flowSchema(document), `${location}: ${JSON.stringify(flowSchema.errors)}`);
  });
}

test('example diagnostics identify obsolete fields and nested input fields', () => {
  for (const field of ['params', 'parameters']) {
    assert.ok(violations({ taskType: 'events.publish', [field]: {} }).some((error) => error.startsWith(`${field}:`)));
  }
  assert.ok(violations({ taskType: 'storage.get', input: { bucketId: 'assets' } }).some((error) => error.startsWith('input/objectKey:')));
  assert.ok(violations({ taskType: 'storage.get', input: { bucketId: 'assets', objectKey: 'key', obsolete: true } })
    .some((error) => error.startsWith('input/obsolete:')));
  assert.ok(violations({ taskType: 'events.publish', input: { topic: 'orders', messages: [{ key: 42 }] } })
    .some((error) => error.startsWith('input/messages/0/key/')));
});

for (const { location, document } of taskExamples) {
  for (const node of tasks(document).filter((node) => ['db.query', 'events.publish', 'http.request'].includes(node.taskType))) {
    test(`published Flow worker dispatch: ${location} task ${node.id}`, async () => {
      const tenant = { tenantId: 'example-tenant', workspaceId: 'example-workspace' };
      tenant.executionToken = mintExecutionToken(tenant.tenantId, tenant.workspaceId);
      let received;
      const output = await dispatchTask({ nodeId: node.id, taskType: node.taskType, node, params: node.input, tenant }, {
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
        dispatcherFactory: async () => ({}),
        http: async (url, request) => { received = { url, ...request }; return { status: 200, text: async () => 'ok' }; },
        executePostgresData: async (_registry, request) => { received = request; return { items: [] }; },
        executeEvents: async (request) => { received = request; return { published: request.payload.messages.length }; },
      });
      assert.equal(output.output.status, 'success');
      if (node.taskType !== 'http.request') {
        assert.equal(received.workspaceId, tenant.workspaceId);
        assert.equal(received.identity.tenantId, tenant.tenantId);
      }
      if (node.taskType === 'db.query') {
        for (const field of ['operation', 'databaseName', 'schemaName', 'tableName', 'filter']) {
          assert.deepEqual(received[field], node.input[field], `${location}: task ${node.id}: input.${field}`);
        }
      } else if (node.taskType === 'http.request') {
        assert.equal(received.url, node.input.url);
        assert.equal(received.method, node.input.method ?? 'GET');
        assert.equal(received.body, node.input.body);
      } else {
        assert.equal(received.topic, node.input.topic);
        assert.deepEqual(received.payload.messages, node.input.messages);
      }
    });
  }
}
