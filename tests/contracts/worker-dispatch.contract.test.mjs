import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { buildNativeDispatch } from '../../apps/control-plane/serverless-native-dispatch.mjs';
import { nativeFixture } from '../support/native-dispatch-fixture.mjs';

const root = new URL('../../', import.meta.url);
const bytes = path => readFileSync(new URL(path, root));
const read = path => JSON.parse(bytes(path));
const manifest = read('docs/contracts/worker-execution-api.manifest.json');
const local = 'docs/contracts/serverless/dispatch-envelope/';
const revisionPath = 'docs/contracts/serverless/revision-record/revision-record.v1.schema.json';
const ajv = new Ajv2020({ allErrors: true, strict: false });
// Validate the upstream date-time annotation without fetching formats or schemas.
ajv.addFormat('date-time', value => /^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)));
for (const file of manifest.files.filter(file => file.schema_id)) ajv.addSchema(read(file.path));
ajv.addSchema(read(revisionPath));
const internal = ajv.compile(read(`${local}dispatch-envelope.v1.schema.json`));
const upstream = ajv.getSchema('urn:falcone:contracts:worker-execution-api:1:execute');

function checkMapping(envelope) {
  assert.equal(internal(envelope), true, JSON.stringify(internal.errors));
  const { revision: r, verified_identity: identity, execute: e } = envelope;
  assert.deepEqual(e.credential, identity);
  assert.deepEqual(e.projection, envelope.verified_projection);
  assert.equal(e.admitted_revision, r.revision_id);
  assert.equal(e.projection.revision, r.revision_id);
  assert.equal(e.projection.runtime_mode, r.runtime_mode);
  assert.equal(identity.revision, r.revision_id);
  assert.equal(identity.tenant, r.tenant_id);
  assert.equal(identity.workspace, r.workspace_id);
  assert.equal(e.workspace, r.workspace_id);
  assert.equal(identity.activation, e.activation_id);
  assert.equal(identity.attempt, e.attempt_id);
  assert.equal(e.execution_kind, 'http');
  assert.equal(r.runtime_mode, 'wasm');
}

function checkProvenance(entries = manifest.files, load = bytes) {
  assert.equal(manifest.commit, '9a103abbd1e2e6b7a3ec627df0df2b292206c218');
  assert.equal(manifest.repository, 'gntik-ai/falcone-serverless');
  assert.equal(manifest.version, 1);
  for (const file of entries) {
    const content = load(file.path);
    assert.equal(createHash('sha256').update(content).digest('hex'), file.sha256, file.path);
    assert.equal(createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex'), file.git_blob, file.path);
    if (file.schema_id) assert.equal(JSON.parse(content).$id, file.schema_id);
  }
}

test('worker v1 provenance verifies every imported byte and detects mutation and wrong digest', () => {
  checkProvenance();
  assert.throws(() => checkProvenance(manifest.files, path => Buffer.concat([bytes(path), Buffer.from(' ')])));
  assert.throws(() => checkProvenance([{ ...manifest.files[0], sha256: '0'.repeat(64) }]));
  const walk = path => readdirSync(new URL(path, root), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(`${path}/${entry.name}`) : [`${path}/${entry.name}`]);
  assert.deepEqual(walk('docs/contracts/worker-execution-api').sort(), manifest.files.filter(f => f.path.startsWith('docs/contracts/worker-execution-api/')).map(f => f.path).sort());
});

test('all imported schema references and definitions resolve offline', () => {
  const visit = (value, id) => {
    if (!value || typeof value !== 'object') return;
    if (value.$id) id = value.$id;
    if (value.$ref) assert.ok(ajv.getSchema(value.$ref.startsWith('#') ? id + value.$ref : value.$ref), value.$ref);
    for (const child of Object.values(value)) visit(child, id);
  };
  for (const file of manifest.files.filter(f => f.schema_id)) {
    assert.ok(ajv.getSchema(file.schema_id));
    visit(read(file.path), file.schema_id);
  }
});

test('standalone wasm revision maps exactly to internal and upstream fixtures', () => {
  const envelope = read(`${local}fixtures/wasm.internal.json`);
  assert.deepEqual(envelope.revision, read('docs/contracts/serverless/revision-record/fixtures/wasm.json'));
  checkMapping(envelope);
  assert.equal(upstream(envelope.execute), true, JSON.stringify(upstream.errors));
  assert.deepEqual(envelope.execute, read(`${local}fixtures/wasm.execute.json`));
});

for (const [name, mutate] of [
  ['missing revision', e => delete e.revision.revision_id],
  ['missing identity', e => delete e.verified_identity],
  ['missing mode', e => delete e.execute.projection.runtime_mode],
  ['wrong local version', e => { e.version = '2'; }],
  ['wrong worker version', e => { e.execute.version = '2'; }],
  ['wrong digest', e => { e.execute.projection.artifact_digest = 'sha256:bad'; }],
  ['valid digest mutation', e => { e.execute.projection.artifact_digest = 'sha256:' + 'c'.repeat(64); }],
  ['revision mutation', e => { e.execute.admitted_revision = 'other'; }],
  ['mode mutation', e => { e.execute.projection.runtime_mode = 'oci'; }],
  ['tenant mismatch', e => { e.execute.credential.tenant = 'other'; }],
  ['workspace mismatch', e => { e.execute.workspace = 'other'; }],
  ['activation mismatch', e => { e.execute.activation_id = 'other'; }],
  ['attempt mismatch', e => { e.execute.attempt_id = 'other'; }],
  ['invented worker field', e => { e.execute.function_id = 'invented'; }],
]) {
  test(`dispatch mapping rejects ${name}`, () => {
    const envelope = read(`${local}fixtures/wasm.internal.json`);
    mutate(envelope);
    assert.throws(() => checkMapping(envelope));
  });
}

test('dispatch artifacts retain the existing functions-api refusal bodies and code set', () => {
  assert.equal(createHash('sha256').update(bytes('docs/contracts/serverless/functions-api/refusals.v1.1.json')).digest('hex'),
    '10f7cd6236bbe42ed53442c406a173e9dbe98ad36f54e154083325bb5923bf06');
});

test('internal and upstream schemas reject each missing required field', () => {
  const envelope = read(`${local}fixtures/wasm.internal.json`);
  for (const field of read(`${local}dispatch-envelope.v1.schema.json`).required) {
    const candidate = structuredClone(envelope);
    delete candidate[field];
    assert.equal(internal(candidate), false, field);
  }
  const executeSchema = read('docs/contracts/worker-execution-api/execute-request.v1.schema.json');
  for (const field of executeSchema.required) {
    const candidate = structuredClone(envelope.execute);
    delete candidate[field];
    assert.equal(upstream(candidate), false, field);
  }
});

test('standalone native adapter builds both validated contracts from the pinned reader snapshot', () => {
  const { snapshot, context } = nativeFixture();
  const envelope = buildNativeDispatch(snapshot, { parameters: { __ow_path: '/example' } }, context);
  checkMapping(envelope);
  assert.equal(upstream(envelope.execute), true, JSON.stringify(upstream.errors));
  assert.deepEqual(envelope, read(`${local}fixtures/wasm.internal.json`));
  assert.deepEqual(envelope.execute, read(`${local}fixtures/wasm.execute.json`));
});
