import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import { prepareComponent, readRecord, sha256, validateComponentWit, componentManifest, fixtureRoot } from '../../scripts/lib/python-alpha-component.mjs';
import { publishComponent, registryRepository } from '../../scripts/lib/python-component-registry.mjs';
import { readOwnerWorkloads } from '../support/python-alpha-staging.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('built source equals the journey source and preserves its original adapter bytes', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'python-component-'));
  try {
    const output = join(parent, 'build');
    const prepared = prepareComponent(output);
    const [journey] = await readOwnerWorkloads();
    const original = readFileSync(join(fixtureRoot, 'json-transform/handler.py'), 'utf8')
      + '\n\ndef handle(params):\n    return json.loads(Handler().handle(json.dumps(params).encode()))\n';
    assert.equal(prepared.source, journey.source);
    assert.equal(prepared.source, original);
    assert.equal(readFileSync(join(output, 'source.py'), 'utf8'), journey.source);
    // Exercise the typed bridge too: it must call the appended journey handle.
    const result = execFileSync('python3', ['-B', '-c', `
import json, sys, types
sys.path.insert(0, ${JSON.stringify(output)})
module = types.ModuleType('wit_world')
module.exports = types.SimpleNamespace(Handler=object)
sys.modules['wit_world'] = module
import app, source
params = ${JSON.stringify(journey.input)}
assert json.loads(app.Handler().handle(json.dumps(params).encode())) == ${JSON.stringify(journey.expected)}
source.handle = lambda params: {'journey_entrypoint': True}
assert json.loads(app.Handler().handle(b'{}')) == {'journey_entrypoint': True}
print('passed')
`], { encoding: 'utf8' });
    assert.equal(result.trim(), 'passed');
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test('a changed input or journey source pin fails before compilation', () => {
  const record = readRecord();
  const parent = mkdtempSync(join(tmpdir(), 'python-component-pins-'));
  try {
    for (const path of Object.keys(record.inputs)) {
      const changed = structuredClone(record);
      changed.inputs[path] = sha256('one changed byte');
      assert.throws(() => prepareComponent(join(parent, 'build'), changed), /Pinned input changed/);
    }
    assert.throws(() => prepareComponent(join(parent, 'build'), { ...record, sourceDigest: sha256('changed') }), /Journey source changed/);
    assert.equal(record.compiler.requirementsDigest, record.inputs['component/requirements.lock']);
    assert.equal(record.compiler.version, '0.25.1');
    assert.equal(record.compilation, 'compilation reproducibility unproven');
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

const { allowance } = readPythonOwnerImport();
const validWit = [...allowance.imports.map(name => `  import ${name};`), `  export ${allowance.entryPoint.split('#')[0]};`].join('\n');
test('component metadata must preserve all eight owner imports and only the handler export', () => {
  validateComponentWit(validWit, allowance);
  for (const invalid of [validWit + '\n  import wasi:cli/environment@0.2.9;',
    validWit + '\n  export exports: interface {', validWit.replace(/^.*\n/, '')]) {
    assert.throws(() => validateComponentWit(invalid, allowance));
  }
});

const bytes = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);
const measured = () => ({ ...readRecord(), artifactId: sha256(bytes), validation: 'passed',
  ci: { commit: 'a'.repeat(40), url: 'https://github.com/gntik-ai/falcone/actions/runs/123', attempt: '1' } });

function registry({ corrupt = false, privatePackage = false, foreignUpload = false } = {}) {
  const blobs = new Map();
  let manifest;
  const calls = [];
  return { calls, request: async (target, options) => {
    const url = new URL(target);
    calls.push({ url, options });
    assert.equal(url.origin, 'https://ghcr.io');
    if (url.pathname === '/token') {
      if (!options.headers.Authorization && privatePackage) return new Response('', { status: 403 });
      return Response.json({ token: options.headers.Authorization ? 'write-session' : 'anonymous-session' });
    }
    assert.ok(url.pathname.startsWith(`/v2/${registryRepository}/`));
    if (url.pathname.endsWith('/tags/list')) {
      assert.equal(options.headers.Authorization, 'Bearer anonymous-session');
      return Response.json({ tags: ['git-existing'] });
    }
    if (options.method === 'POST') return new Response(null, { status: 202,
      headers: { location: foreignUpload ? 'https://example.com/upload' : `/v2/${registryRepository}/blobs/uploads/1` } });
    if (options.method === 'PUT' && url.pathname.includes('/blobs/')) {
      blobs.set(url.searchParams.get('digest'), options.body);
      return new Response(null, { status: 201 });
    }
    if (options.method === 'PUT') {
      manifest = options.body;
      return new Response(null, { status: 201 });
    }
    assert.equal(options.headers.Authorization, 'Bearer anonymous-session');
    const body = url.pathname.includes('/manifests/') ? manifest : blobs.get(url.pathname.split('/').at(-1));
    return new Response(corrupt && body === bytes ? Buffer.from('changed') : body);
  } };
}

test('publication uploads the measured bytes and verifies the manifest, layer and build record anonymously', async () => {
  const mock = registry();
  const record = measured();
  const result = await publishComponent(bytes, record, { token: 'test-token', actor: 'test-actor', request: mock.request });
  const built = componentManifest(bytes, record);
  assert.equal(result.ociDigest, sha256(built.manifest));
  assert.equal(result.artifactId, sha256(bytes));
  assert.equal(result.anonymousPull, 'passed');
  assert.equal(record.registry, `ghcr.io/${registryRepository}`);
  const push = mock.calls.find(call => call.options.method === 'PUT' && call.url.pathname.includes('/manifests/'));
  assert.ok(push.url.pathname.endsWith('/python-json-transform-run-123-1'));
  const manifest = JSON.parse(built.manifest);
  assert.deepEqual(manifest.layers.map(layer => layer.digest), [record.artifactId]);
  assert.equal(manifest.annotations['io.falcone.fixture-commit'], record.fixture.commit);
  assert.equal(manifest.annotations['io.falcone.componentize-py'], '0.25.1');
  assert.equal(manifest.annotations['io.falcone.artifact-id'], record.artifactId);
  assert.equal(JSON.parse(built.config).ci.url, record.ci.url);
  assert.ok(!built.config.includes('test-token'));
});

test('publication refuses changed bytes, corrupt pulls, private packages and foreign upload locations', async () => {
  const options = { token: 'test-token', actor: 'test-actor' };
  await assert.rejects(publishComponent(Buffer.from('changed'), measured(), { ...options, request: registry().request }), /bytes changed/);
  for (const setup of [{ corrupt: true }, { privatePackage: true }, { foreignUpload: true }]) {
    await assert.rejects(publishComponent(bytes, measured(), { ...options, request: registry(setup).request }));
  }
});

test('workflow builds once on PRs and main and publishes only main pushes with its own token', () => {
  const workflow = parse(readFileSync(new URL('../../.github/workflows/python-json-transform.yml', import.meta.url), 'utf8'));
  assert.ok('pull_request' in workflow.on);
  assert.deepEqual(workflow.on.push.branches, ['main']);
  const steps = workflow.jobs.build.steps;
  assert.equal(steps.filter(step => step.run?.includes('scripts/build-json-transform-component.mjs')).length, 1);
  const publisher = steps.find(step => step.run?.includes('scripts/publish-json-transform-component.mjs'));
  assert.match(publisher.if, /github.event_name == 'push'/);
  assert.match(publisher.if, /github.ref == 'refs\/heads\/main'/);
  assert.equal(publisher.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.ok(steps.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.if === 'always()'));
  for (const step of steps.filter(step => step.uses)) assert.match(step.uses, /@[a-f0-9]{40}$/);
});
