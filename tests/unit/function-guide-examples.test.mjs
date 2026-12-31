import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { FUNCTION_LANGUAGES, languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { usesSecretHelper } from '../../apps/control-plane/function-secret-refs.mjs';
import { checkGuideExample } from '../support/function-guide-rules.mjs';

// Admission and guide example rules are separate checks; neither runs the builder.
const require = createRequire(new URL('../../apps/web-console-next/package.json', import.meta.url));
const ts = require('typescript');
const page = readFileSync(new URL('../../docs-site/guide/function-examples.md', import.meta.url), 'utf8');
const kinds = ['minimal', 'settings', 'secret', 'https', 'date', 'failure'];
const languages = FUNCTION_LANGUAGES.map(item => item.builderLanguage);
const pythonRunner = fileURLToPath(new URL('../support/function-example-python.py', import.meta.url));
const python = 'python3';

function examplesFrom(markdown) {
  const blocks = [...markdown.matchAll(/<!-- function-example ([^\n]+) -->\s*```(\w+)\n([\s\S]*?)\n```/g)];
  const fences = [...markdown.matchAll(/^```[^\n]*\n[\s\S]*?^```$/gm)];
  assert.equal([...markdown.matchAll(/<!-- function-example /g)].length, blocks.length, 'Every marker must belong to one source block');
  assert.equal(blocks.length, fences.length, 'Every source block must have a function-example marker');
  const seen = new Set();
  const examples = blocks.map(([, marker, fence, source]) => {
    const example = { ...JSON.parse(marker), source };
    assert.ok(languages.includes(example.language), `Unknown language: ${example.language}`);
    assert.ok(kinds.includes(example.kind), `Unknown kind: ${example.kind}`);
    assert.equal(fence, example.language === 'dotnet' ? 'csharp' : example.language, 'Fence must match the language');
    const id = `${example.language}/${example.kind}`;
    assert.ok(!seen.has(id), `Duplicate example: ${id}`);
    seen.add(id);
    assert.deepEqual(example.input, {});
    assert.ok(Array.isArray(example.logs), `${id} must state its logs`);
    assert.equal(Object.hasOwn(example, 'error'), example.kind === 'failure', `${id} must state its expected outcome`);
    assert.equal(Object.hasOwn(example, 'result'), example.kind !== 'failure', `${id} must state its expected outcome`);
    return example;
  });
  for (const language of languages) for (const kind of kinds) {
    assert.ok(seen.has(`${language}/${kind}`), `Missing example: ${language}/${kind}`);
  }
  assert.equal(examples.length, 36);
  return examples;
}

const examples = examplesFrom(page);

// Exercise the real deployment handler's admission checks. Only persistence and the
// workspace/secret services are stand-ins. This does not exercise builder source checks.
async function admit(example, execution = {}) {
  const language = languageForBuild(example.language);
  const workspace = { id: 'workspace-placeholder', tenant_id: 'tenant-placeholder' };
  const pool = { query: async (sql, args) => ({ rows: sql.includes('INSERT INTO function_builds') ? [{ build_id: args[0] }] : [] }) };
  return FN_HANDLERS.fnDeploy({
    pool, params: {}, functionSecretLockHeld: true,
    knativeRuntime: { functionsEnabled: true, status: () => ({ state: 'ready' }), canServeWorkloads: () => true },
    identity: { sub: 'user-placeholder', username: 'builder-placeholder', tenantId: workspace.tenant_id,
      workspaceId: workspace.id, workspaceIds: [workspace.id], actorType: 'tenant_owner', roles: ['workspace_owner'] },
    env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_SOURCE_BUILD: 'beta', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_SOURCE_BUILD_TESTERS: 'builder-placeholder', FUNCTION_EGRESS_ENABLED: 'true', PUBLIC_DOMAIN_ROOT: 'installation.example.org' },
    store: { getWorkspace: async () => workspace, getFnActionByName: async () => null,
      upsertFnAction: async (_db, row) => ({ ...row, resource_id: row.resourceId, tenant_id: row.tenantId,
        workspace_id: row.workspaceId, entrypoint: row.entrypoint, version: 1 }) },
    vaultStore: { getValue: async () => 'x'.repeat(8) },
    body: { tenantId: workspace.tenant_id, workspaceId: workspace.id, actionName: 'example-placeholder',
      source: { kind: 'inline_code', inlineCode: example.source },
      execution: { runtime: language.runtimeIds[0], entrypoint: language.entryPoint,
        environment: example.kind === 'settings' ? { APP_LABEL: 'example' } : {},
        secrets: example.kind === 'secret' ? [{ name: 'example-secret' }] : [],
        allowedHosts: example.kind === 'https' ? ['example.org'] : [], ...execution } },
  });
}

function helper() {
  return {
    http(method, url, options = {}) {
      if (arguments.length < 2 || arguments.length > 3 || typeof method !== 'string'
        || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method)
        || typeof url !== 'string') throw new TypeError('HTTP requires method, url and optional options');
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('HTTP options must be an object');
      if (options.headers !== undefined && (!options.headers || typeof options.headers !== 'object')) throw new TypeError('HTTP headers must be an object or pairs');
      if (options.body !== undefined && typeof options.body !== 'string' && !(options.body instanceof Uint8Array)) throw new TypeError('HTTP body must be text or bytes');
      if (url !== 'https://example.org/') throw new Error('HTTP_DENIED');
      return { status: 200, headers: [], body: new TextEncoder().encode('example response') };
    },
    secret(name) {
      if (arguments.length !== 1 || typeof name !== 'string') throw new TypeError('Secret requires a name');
      if (name !== 'example-secret') throw new Error('SECRET_DENIED');
      return 'x'.repeat(8);
    },
  };
}

async function runExample(example) {
  if (example.language === 'python') {
    const child = spawnSync(python, [pythonRunner], { input: JSON.stringify(example), encoding: 'utf8', timeout: 5000 });
    assert.ok(!child.error, `Python 3 is required to run the Function guide examples: ${child.error?.message}`);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  const logs = [];
  const module = { exports: {} };
  let clock = 0;
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const code = ts.transpileModule(example.source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  try {
    const context = { exports: module.exports, console: { log: value => logs.push(value) },
      process: { env: Object.freeze({ APP_LABEL: 'example' }) }, Date: FixedDate,
      falcone: helper(), TextDecoder, Uint8Array, input: example.input };
    runInNewContext(code, context, { timeout: 1000 });
    logs.length = 0;
    clock = 1798718400000;
    // Keep synchronous calls under the VM deadline too.
    const result = await runInNewContext('exports.main(input)', context, { timeout: 1000 });
    return { result: JSON.parse(JSON.stringify(result)), logs };
  } catch (error) {
    return { error: `${error.name}: ${error.message}`, logs };
  }
}

for (const example of examples) {
  test(`${example.language}/${example.kind} passes deployment admission and guide example rules${['go', 'java', 'dotnet'].includes(example.language) ? ' (not compiled or run)' : ''}`, async () => {
    checkGuideExample(example);
    const result = await admit(example);
    assert.equal(result.statusCode, 202, JSON.stringify(result));
    assert.ok(result.body.buildId);
    assert.equal(usesSecretHelper(example.language, example.source), example.kind === 'secret');
  });
  if (['python', 'javascript', 'typescript'].includes(example.language)) {
    test(`${example.language}/${example.kind} produces the documented outcome`, { timeout: 10000 }, async () => {
      const expected = { logs: example.logs, ...(example.kind === 'failure' ? { error: example.error } : { result: example.result }) };
      assert.deepEqual(await runExample(example), expected);
    });
  }
}

test('missing, duplicate and unmarked examples are rejected', () => {
  const block = page.match(/<!-- function-example [^\n]+ -->\s*```\w+\n[\s\S]*?\n```/)[0];
  assert.throws(() => examplesFrom(page.replace(block, '')), /Missing example/);
  assert.throws(() => examplesFrom(`${page}\n${block}`), /Duplicate example/);
  assert.throws(() => examplesFrom(page.replace(/<!-- function-example [^\n]+ -->/, '')), /must have a function-example marker/);
  assert.throws(() => examplesFrom(`${page}\n<!-- function-example {} -->`), /Every marker must belong/);
  assert.throws(() => examplesFrom(`${page}\n\x60\x60\x60\nplain source\n\x60\x60\x60`), /must have a function-example marker/);
});

test('an intentionally broken example fails the documented-result check', async () => {
  const example = examples.find(item => item.language === 'javascript' && item.kind === 'minimal');
  const actual = await runExample({ ...example, source: example.source.replace('"world"', '"broken"') });
  assert.throws(() => assert.deepEqual(actual.result, example.result), assert.AssertionError);
});

test('the Python HTTPS example rejects attribute access on the dict response', async () => {
  const example = examples.find(item => item.language === 'python' && item.kind === 'https');
  const source = example.source.replace('response["status"]', 'response.status');
  const actual = await runExample({ ...example, source });
  assert.equal(actual.error, "AttributeError: 'dict' object has no attribute 'status'");
  assert.throws(() => assert.deepEqual(actual.result, example.result), assert.AssertionError);
});

test('the HTTP stand-ins reject the wrong signature and return bytes', () => {
  const falcone = helper();
  assert.throws(() => falcone.http({ method: 'GET', url: 'https://example.org/' }), TypeError);
  assert.throws(() => falcone.http('GET', 'https://example.org/', { body: 42 }), TypeError);
  assert.ok(falcone.http('GET', 'https://example.org/').body instanceof Uint8Array);
  const child = spawnSync(python, ['-c',
    'import runpy, sys; h = runpy.run_path(sys.argv[1])["http"]; assert isinstance(h("GET", "https://example.org/")["body"], bytes); assert isinstance(h("GET", "https://example.org/"), dict)\ntry:\n h({"method": "GET"}, "https://example.org/")\nexcept RuntimeError as error:\n assert str(error) == "HTTP_FAILED"\nelse:\n raise AssertionError("wrong signature accepted")\ntry:\n h("GET", "https://denied.example.org/")\nexcept RuntimeError as error:\n assert str(error) == "HTTP_DENIED"\nelse:\n raise AssertionError("denied host accepted")', pythonRunner], { encoding: 'utf8', timeout: 5000 });
  assert.ok(!child.error, `Python 3 is required: ${child.error?.message}`);
  assert.equal(child.status, 0, child.stderr);
});

for (const language of ['python', 'javascript', 'typescript']) {
  test(`${language} date read during module initialization is rejected`, async () => {
    const example = examples.find(item => item.language === language && item.kind === 'date');
    const source = language === 'python'
      ? 'import time\nloaded = int(time.time() * 1000)\ndef main(params):\n    return {"unixMs": loaded}'
      : 'const loaded = Date.now(); export function main(params) { return {unixMs: loaded}; }';
    const actual = await runExample({ ...example, source });
    assert.deepEqual(actual.result, { unixMs: 0 });
    assert.throws(() => assert.deepEqual(actual.result, example.result), assert.AssertionError);
  });
}

for (const language of FUNCTION_LANGUAGES.filter(item => item.fixedEntryPoint)) {
  test(`${language.builderLanguage} rejects an entry point other than the repository fixed entry point`, async () => {
    const example = examples.find(item => item.language === language.builderLanguage && item.kind === 'minimal');
    const result = await admit(example, { entrypoint: 'missing_entrypoint' });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, 'VALIDATION_ERROR');
  });
}

test('repository admission rejects invalid secret names and forbidden outside addresses', async () => {
  const example = examples.find(item => item.language === 'python' && item.kind === 'minimal');
  for (const execution of [
    { secrets: [{ name: 'INVALID NAME' }] },
    { allowedHosts: ['http://example.org/'] },
    { allowedHosts: ['127.0.0.1'] },
  ]) {
    const result = await admit(example, execution);
    assert.equal(result.statusCode, 400, JSON.stringify(result));
  }
});

const brokenSources = {
  python: { entry: source => source.replace('def main', 'def mein'), helper: source => source.replace('falcone.http("GET", "https://example.org/")', 'falcone.http(42)'), forbidden: 'import socket, subprocess\n' },
  javascript: { entry: source => source.replace('function main', 'function mein'), helper: source => source.replace('falcone.http("GET", "https://example.org/")', 'falcone.http(42)'), forbidden: 'eval("42");\n' },
  typescript: { entry: source => source.replace('function main', 'function mein'), helper: source => source.replace('falcone.http("GET", "https://example.org/")', 'falcone.http(42)'), forbidden: 'import fs from "node:fs";\n' },
  go: { entry: source => source.replace('func Main', 'func Mein'), helper: source => source.replace('falcone.HTTP("GET", "https://example.org/", nil, nil)', 'falcone.HTTP(42)'), forbidden: 'import ("net"; "os/exec")\n' },
  java: { entry: source => source.replace('Object main', 'Object mein'), helper: source => source.replace('Falcone.http("GET", "https://example.org/", Map.of(), new byte[0])', 'Falcone.fetchIt(42)'), forbidden: 'new ProcessBuilder("example");\n' },
  dotnet: { entry: source => source.replace('Main(JsonObject', 'Mein(JsonObject'), helper: source => source.replace('Falcone.Http("GET", "https://example.org/", new Dictionary<string, string>(), Array.Empty<byte>())', 'Falcone.Http(42)'), forbidden: 'File.ReadAllText("/etc/passwd");\n' },
};
for (const language of languages) {
  for (const kind of ['entry', 'helper', 'forbidden']) {
    test(`${language} guide example rules reject deliberately broken ${kind}`, () => {
      const example = examples.find(item => item.language === language && item.kind === (kind === 'helper' ? 'https' : 'minimal'));
      const mutation = brokenSources[language][kind];
      const source = typeof mutation === 'function' ? mutation(example.source) : mutation + example.source;
      assert.throws(() => checkGuideExample({ ...example, source }), kind === 'entry' ? /entry point/ : kind === 'helper' ? /helper/ : /forbidden/);
    });
  }
  test(`${language} guide example rules reject duplicate entry points`, () => {
    const example = examples.find(item => item.language === language && item.kind === 'minimal');
    assert.throws(() => checkGuideExample({ ...example, source: example.source + '\n' + example.source }), /entry point/);
  });
}

for (const language of ['python', 'go']) {
  test(`${language} guide example rules require the helper import`, () => {
    const example = examples.find(item => item.language === language && item.kind === 'https');
    const source = example.source.replace(/^import .*$/m, '');
    assert.throws(() => checkGuideExample({ ...example, source }), /helper import/);
  });
}

const forbiddenImports = {
  python: 'import pathlib',
  javascript: 'import fs from "node:fs";',
  typescript: 'import fs from "node:fs";',
  go: 'import "net"',
  java: 'import java.io.File;',
  dotnet: 'using System.IO;',
};
for (const language of languages) {
  test(`${language} guide example rules reject imports outside the allow-list`, () => {
    const example = examples.find(item => item.language === language && item.kind === 'minimal');
    assert.throws(() => checkGuideExample({ ...example, source: `${forbiddenImports[language]}\n${example.source}` }), /forbidden import/);
  });
}
