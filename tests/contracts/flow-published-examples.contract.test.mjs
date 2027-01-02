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
  for (const node of tasks(document).filter((node) => ['db.query', 'events.publish', 'http.request'].includes(node.taskType) && node.input?.engine !== 'mongo')) {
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
        for (const field of ['operation', 'databaseName', ...(node.input.engine === 'mongo' ? ['collectionName'] : ['schemaName', 'tableName']), 'filter']) {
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

// Explicit markers distinguish complete flow definitions from inputs and API envelopes.
const { readGuide, validateExample, validateExampleInput, compileExample, topics } = await import('../support/published-flow-guide.mjs');
const guidePages = ['docs-site/guide/flows.md', 'docs-site/guide/flow-examples.md'].map(path => {
  const source = readFileSync(resolve(root, path), 'utf8');
  return { path, source, ...readGuide(source, path) };
});
const guideFlows = new Map(guidePages.flatMap(page => [...page.flows]));
for (const page of guidePages) {
  test(`${page.path} has no retired engine name`, () => assert.doesNotMatch(page.source, /Temporal/i));
  for (const [id, { document, location }] of page.flows) {
    test(`guide example ${id} validates and checks native availability`, () => validateExample(document, location, guideFlows));
    test(`guide example ${id} compiles with the native engine`, async () => {
      const compiled = await compileExample(document, location, guideFlows);
      assert.match(compiled.compiledPlanHash, /^sha256:[a-f0-9]{64}$/);
    });
  }
  for (const { id, document, location } of page.inputs) {
    test(`guide input ${id} matches its flow`, () => {
      assert.ok(page.flows.has(id), `${location}: missing associated flow`);
      validateExampleInput(page.flows.get(id).document, document, location);
    });
  }
}
test('document query requires a configured document database', async () => {
  const { assertNativeStepsAvailable } = await import('../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs');
  const { document } = guideFlows.get('document-query');
  assert.throws(() => assertNativeStepsAvailable(document, {}), /This installation has no document database/);
  assert.doesNotThrow(() => assertNativeStepsAvailable(document, { MONGO_HOST: 'example-db' }));
});

test('all 19 topics have a marked complete flow and input', () => {
  const page = guidePages.find(page => page.path.endsWith('flow-examples.md'));
  for (const topic of topics) {
    assert.ok(page.flows.has(topic), `missing topic: ${topic}`);
    assert.equal(page.inputs.filter(input => input.id === topic).length, 1, `missing or duplicate input: ${topic}`);
  }
  assert.deepEqual([...page.signatures.keys()].sort(), ['curl', 'node', 'url']);
});

test('a broken printed flow, input, or unmarked YAML fails the example checks', async () => {
  const example = guideFlows.get('pause');
  const broken = structuredClone(example.document);
  broken.nodes[0].duration = 'not-a-duration';
  assert.throws(() => validateExample(broken, 'broken example', guideFlows), /FLW-E008/);
  await assert.rejects(compileExample(broken, 'broken example', guideFlows));
  assert.throws(() => validateExampleInput(guideFlows.get('branch').document, { fast: 'yes' }, 'broken input'), /boolean/);
  assert.throws(() => readGuide('```yaml\nname: unmarked\n```\n', 'flow-examples.md'), /unmarked YAML/);
});

const { createServer } = await import('node:http');
const { spawn } = await import('node:child_process');
const { randomBytes } = await import('node:crypto');
const { createPublicFlowHooks } = await import('../../apps/control-plane-executor/src/runtime/public-flow-hooks.mjs');
const { encryptFlowTriggerSecret } = await import('../../apps/control-plane-executor/src/runtime/flow-trigger-secret-crypto.mjs');

function runPrinted(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('printed curl, Node and console requests reach the real public-hook verifier', { timeout: 45000 }, async t => {
  const page = guidePages.find(page => page.path.endsWith('flow-examples.md'));
  const masterKey = randomBytes(32).toString('base64url');
  const secret = randomBytes(32).toString('base64url');
  const row = { ...encryptFlowTriggerSecret(secret, masterKey), tenant_id: 'example-tenant', workspace_id: 'example-workspace',
    flow_id: '00000000-0000-4000-8000-000000000002', version: 1, created_by: 'example-owner',
    definition_json: page.flows.get('web-start').document };
  const deliveries = new Map(), admitted = [], statuses = [];
  // Only metadata storage and engine start are doubles. Authentication, body parsing,
  // input validation, and signature verification all run in createPublicFlowHooks.
  const query = async (sql, values = []) => {
    if (sql.startsWith('SELECT h.*')) return { rows: [row] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.startsWith('WITH accepted_delivery')) return { rows: [] };
    if (sql.startsWith('INSERT INTO flow_hook_digests')) return { rows: [] };
    if (sql.startsWith('SELECT * FROM flow_hook_deliveries')) return { rows: deliveries.has(values[1]) ? [deliveries.get(values[1])] : [] };
    if (sql.startsWith('SELECT count(*)')) return { rows: [{ count: deliveries.size }] };
    if (sql.startsWith('WITH delivery AS')) {
      const delivery = { delivery_id: values[1], prepared: values[2], execution_id: values[3], created_at: values[4] };
      deliveries.set(values[1], delivery);
      return { rows: [delivery] };
    }
    if (sql.startsWith('INSERT INTO flow_hook_refusals')) return { rows: [{ attempts: 1, window_start: new Date() }] };
    if (/^(UPDATE|DELETE|SELECT pg_advisory_unlock)/.test(sql)) return { rows: [] };
    throw new Error('Unexpected public-hook metadata query');
  };
  const hooks = createPublicFlowHooks({ pool: { query, connect: async () => ({ query, release() {} }) }, masterKey,
    prepare: async request => {
      admitted.push(request);
      return { body: {}, workflowId: '00000000-0000-4000-8000-000000000003' };
    }, send: async () => ({ accepted: true }), accept: async () => {},
  });
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    try {
      const result = await hooks.deliver({ hookId: 'example-hook', headers: request.headers, rawBody: Buffer.concat(chunks), sourceAddress: '127.0.0.1' });
      statuses.push(202);
      response.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      statuses.push(error.statusCode ?? 500);
      response.writeHead(error.statusCode ?? 500, { 'content-type': 'application/json' }).end(JSON.stringify({ code: error.code }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const env = { NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', API: `http://127.0.0.1:${server.address().port}`, HOOK_ADDRESS: '/v1/flow-hooks/example-hook', HOOK_SECRET: secret };
  const setup = page.signatures.get('url').body;
  const configured = await runPrinted('bash', ['-c', setup + '\nprintf "%s" "$HOOK_URL"'], env);
  assert.equal(configured.code, 0, configured.stderr);
  assert.equal(configured.stdout, env.API + env.HOOK_ADDRESS);
  env.HOOK_URL = configured.stdout;
  for (const [id, { body }] of page.signatures) {
    if (id === 'url') continue;
    const command = id === 'curl' ? 'bash' : process.execPath;
    const args = id === 'curl' ? ['-c', body] : ['--input-type=module', '-e', body];
    const valid = await runPrinted(command, args, env);
    assert.equal(valid.code, 0, `${id}: ${valid.stderr}`);
    assert.match(valid.stdout, /00000000-0000-4000-8000-000000000003/);
    assert.equal(statuses.at(-1), 202);
    // Run the same printed code with a different secret. No second signing algorithm.
    const invalid = await runPrinted(command, args, { ...env, HOOK_SECRET: randomBytes(32).toString('base64url') });
    assert.notEqual(invalid.code, 0, `${id}: the verifier must reject the wrong secret`);
    assert.equal(statuses.at(-1), 401);
  }
  assert.equal(admitted.length, 2);
  for (const request of admitted) assert.deepEqual(request.input, { message: 'hello' });
  // Render the same shell template used in both console languages and execute it.
  const consoleSource = readFileSync(resolve(root, 'apps/web-console-next/src/pages/flowStarts/PublishedStarts.tsx'), 'utf8');
  const template = /const example = (`[^`]+`)/.exec(consoleSource)?.[1];
  assert.ok(template);
  const consoleCommand = new Function('address', `return ${template}`)(env.HOOK_URL);
  row.definition_json = { ...row.definition_json, inputs: {} };
  const consoleResult = await runPrinted('bash', ['-c', consoleCommand], { ...env, FLOW_HOOK_SECRET: secret });
  assert.equal(consoleResult.code, 0, consoleResult.stderr);
  assert.equal(statuses.at(-1), 202);
  assert.deepEqual(admitted.at(-1).input, {});

});

test('native compiler fixtures match their recorded upstream bytes', async () => {
  const { createHash } = await import('node:crypto');
  const directory = resolve(root, 'tests/fixtures/workflow-rc1-compiler');
  const provenance = JSON.parse(readFileSync(resolve(directory, 'provenance.json')));
  for (const [path, digest] of Object.entries(provenance.sha256)) {
    assert.equal(createHash('sha256').update(readFileSync(resolve(directory, path + '.txt'))).digest('hex'), digest, path);
  }
});


test('printed branch conditions resolve native input and node output paths', async () => {
  const { evaluate } = await import('../support/published-flow-guide.mjs');
  const flow = guideFlows.get('guide-output-branch').document;
  const condition = flow.nodes.find(node => node.type === 'branch').arms[0].when;
  const input = guidePages.flatMap(page => page.inputs).find(input => input.id === 'guide-output-branch').document;
  const nodes = { checkStock: { output: { status: 'success' } } };
  assert.equal(evaluate(condition, { input, nodes }), true);
  assert.equal(evaluate(condition, { input: { amount: 100 }, nodes }), false);
  assert.equal(evaluate(condition, { input, nodes: { checkStock: { output: { status: 'failed' } } } }), false);
  assert.throws(() => evaluate('checkStock.status == "success" && amount > 1000', { input, nodes }), /INVALID_EXPRESSION/);

  const fastCondition = guideFlows.get('branch').document.nodes[0].arms[0].when;
  for (const fast of [true, false]) {
    assert.equal(evaluate(fastCondition, { input: { fast }, nodes: {} }), fast);
  }
  const guide = guidePages.find(page => page.path.endsWith('/flows.md'));
  const approvalCondition = /`when: ([^`]+)`/.exec(guide.source)[1];
  for (const approved of [true, false]) {
    assert.equal(evaluate(approvalCondition, { input: {}, nodes: { review: { output: { approved } } } }), approved);
  }
});
