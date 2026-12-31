import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import Ajv from 'ajv';
import { validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';
import { listTaskTypes } from '../../apps/workflow-worker/src/activities/catalog.mjs';
import { assertNativeStepsAvailable, translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';
import { POSTGRES_DATA_API_OPERATIONS } from '../../packages/adapters/src/postgresql-data-api.mjs';
import { MONGO_DATA_API_OPERATIONS } from '../../packages/adapters/src/mongodb-data-api.mjs';
import { pinNativeSubFlows } from '../../apps/control-plane-executor/src/runtime/native-flow-references.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workerPackage = new URL('../../apps/workflow-worker/package.json', import.meta.url);
const require = createRequire(workerPackage);
const { transpileModule, ModuleKind, ScriptTarget } = require('typescript');
const modules = new Map();
function compilerModule(name) {
  if (modules.has(name)) return modules.get(name);
  let source = readFileSync(resolve(root, 'tests/fixtures/workflow-rc1-compiler', name + '.txt'), 'utf8');
  if (name === 'definitions/index.ts') source = source.split('type Result =')[0]
    .replace(/^import .* from '..\/persistence\/index.js';\n/m, '');
  let js = transpileModule(source, { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } }).outputText;
  js = js.replace(/from ['"](\.[^'"]+\.js)['"]/g, (_, path) => {
    const child = resolve('/', dirname(name), path).slice(1).replace(/\.js$/, '.ts');
    return `from '${compilerModule(child)}'`;
  }).replaceAll('createRequire(import.meta.url)', `createRequire(${JSON.stringify(workerPackage.href)})`);
  const url = `data:text/javascript;base64,${Buffer.from(js).toString('base64')}`;
  modules.set(name, url);
  return url;
}
const { compileDefinition } = await import(compilerModule('definitions/index.ts'));
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addFormat('uri', value => { try { return Boolean(new URL(value).protocol); } catch { return false; } });
const schema = ajv.compile(JSON.parse(readFileSync(resolve(root, 'packages/internal-contracts/src/flow-definition.json'))));
const catalog = listTaskTypes();
const taskSchemas = new Map(catalog.map(task => [task.name, ajv.compile(task.inputSchema)]));
export const childId = '00000000-0000-4000-8000-000000000001';
const scope = { tenantId: 'example-tenant', workspaceId: 'example-workspace', actorSubject: 'example-owner' };
export const topics = ['relational-query', 'document-query', 'file', 'function', 'publish-event', 'web-request', 'email', 'ai-answer', 'pause', 'branch', 'parallel', 'approval', 'loop', 'sub-flow', 'failure-step', 'run-time-limit', 'schedule', 'web-start', 'event-start'];

export function readGuide(source, path) {
  const flows = new Map(), inputs = [], signatures = new Map();
  for (const match of source.matchAll(/^```(\w+)([^\n]*)\n([\s\S]*?)^```\s*$/gm)) {
    const [, language, info, body] = match;
    const location = `${path}:${source.slice(0, match.index).split('\n').length}`;
    const marker = /\b(example|example-input|example-signature)=([\w-]+)/.exec(info);
    if (path.endsWith('flow-examples.md') && /^(yaml|yml)$/.test(language)) assert.ok(marker, `${location}: unmarked YAML`);
    if (!marker) {
      assert.ok(!/\bexample(?:-input|-signature)?=/.test(info), `${location}: malformed example marker`);
      continue;
    }
    const [, kind, id] = marker;
    if (kind === 'example-signature') {
      assert.ok(!signatures.has(id), `${location}: duplicate signature example`);
      signatures.set(id, { language, body });
    } else {
      assert.ok(['yaml', 'yml', 'json'].includes(language), `${location}: invalid example language`);
      const document = language === 'json' ? JSON.parse(body) : parse(body);
      if (kind === 'example-input') inputs.push({ id, document, location });
      else {
        assert.ok(!flows.has(id), `${location}: duplicate flow example`);
        flows.set(id, { document, location });
      }
    }
  }
  return { flows, inputs, signatures };
}

function checkNativeAvailability(definition, expectedUnavailable) {
  if (expectedUnavailable === 'NATIVE_MONGO_UNAVAILABLE') {
    assert.throws(() => assertNativeStepsAvailable(definition), error => {
      assert.equal(error.statusCode, 422);
      assert.equal(error.code, 'FLOW_VALIDATION_FAILED');
      assert.equal(error.message, 'MongoDB steps are not available yet');
      assert.deepEqual(error.errors, [{ code: 'NATIVE_MONGO_UNAVAILABLE', nodeId: 'readDocs',
        path: '/nodes/0/input/engine', message: 'MongoDB steps are not available yet', params: { nodeId: 'readDocs' } }]);
      return true;
    }, 'MongoDB availability changed: update the documented refusal');
  } else {
    assert.equal(expectedUnavailable, undefined);
    assertNativeStepsAvailable(definition);
  }
}

export function validateExample(definition, location, children, expectedUnavailable) {
  checkNativeAvailability(definition, expectedUnavailable);
  assert.ok(schema(definition), `${location}: ${JSON.stringify(schema.errors)}`);
  const result = validateFlowDefinition(definition, {
    nativeFlow: true, taskTypeCatalog: catalog.map(task => task.name),
    resolveSubFlow: ref => ref.flowId === childId && ref.flowVersion === '1' && children.has('child'),
  });
  assert.ok(result.ok, `${location}: ${JSON.stringify(result.errors)}`);
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'task') {
      const check = taskSchemas.get(value.taskType);
      assert.ok(check, `${location}: unknown task ${value.taskType}`);
      assert.ok(check(value.input ?? {}), `${location}: ${JSON.stringify(check.errors)}`);
      if (value.taskType === 'db.query') {
        const operations = value.input.engine === 'mongo' ? MONGO_DATA_API_OPERATIONS : POSTGRES_DATA_API_OPERATIONS;
        assert.ok(operations.includes(value.input.operation), `${location}: invalid data API operation`);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(definition);
}

export function validateExampleInput(definition, input, location) {
  const fields = definition.inputs ?? {};
  const check = ajv.compile({ type: 'object', additionalProperties: false,
    properties: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, { type: field.type }])),
    required: Object.entries(fields).filter(([, field]) => field.required && !Object.hasOwn(field, 'default')).map(([name]) => name),
  });
  assert.ok(check(input), `${location}: ${JSON.stringify(check.errors)}`);
}

export async function compileExample(definition, location, children, expectedUnavailable) {
  checkNativeAvailability(definition, expectedUnavailable);
  // Publication lookups use only the child printed on the page, in the same scope.
  const child = children.get('child')?.document;
  const identity = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const store = {
    getDefinition: async request => {
      assert.equal(request.flowId, childId);
      assert.equal(request.workspaceId, scope.workspaceId);
      return { publishedVersion: 1 };
    },
    getVersion: async request => {
      assert.equal(request.version, 1);
      assert.ok(child, `${location}: child must be printed`);
      return { definition: child };
    },
  };
  const acceptDefinition = async (_, body) => compileDefinition(scope, translateNativeDefinition(body));
  try {
    const pinned = await pinNativeSubFlows({ definition, flowId: '00000000-0000-4000-8000-000000000002', identity, store, acceptDefinition });
    return compileDefinition(scope, translateNativeDefinition({ definition: pinned, flowId: '00000000-0000-4000-8000-000000000002', version: 1 }));
  } catch (error) {
    throw new Error(`${location}: native compilation refused: ${error.message}`);
  }
}
