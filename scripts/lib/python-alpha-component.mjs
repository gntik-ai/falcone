import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assemblePythonAlphaSource } from './python-alpha-source.mjs';

export const fixtureRoot = fileURLToPath(new URL('../../tests/fixtures/python-alpha/', import.meta.url));
export const sha256 = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export const readRecord = () => JSON.parse(readFileSync(join(fixtureRoot, 'component-record.json')));

export function prepareComponent(output, record = readRecord()) {
  const provenance = JSON.parse(readFileSync(join(fixtureRoot, 'provenance.json')));
  assert.equal(record.fixture.repository, provenance.repository);
  assert.equal(record.fixture.commit, provenance.commit);
  assert.equal(record.fixture.path, provenance.files[0].path);
  assert.equal(sha256(readFileSync(join(fixtureRoot, 'json-transform/handler.py'))), `sha256:${provenance.files[0].sha256}`);
  for (const [path, digest] of Object.entries(record.inputs)) {
    assert.ok(!path.includes('..') && !path.startsWith('/'), 'Invalid input path');
    assert.equal(sha256(readFileSync(join(fixtureRoot, path))), digest, `Pinned input changed: ${path}`);
  }
  const source = assemblePythonAlphaSource(readFileSync(join(fixtureRoot, 'json-transform/handler.py'), 'utf8'));
  assert.equal(sha256(source), record.sourceDigest, 'Journey source changed; review and update the input pins');
  mkdirSync(output, { recursive: false });
  writeFileSync(join(output, 'source.py'), source);
  for (const name of ['app.py', 'host.wit', 'sample.wac']) copyFileSync(join(fixtureRoot, 'component', name), join(output, name));
  return { source, record, output: resolve(output) };
}

export function validateComponentWit(wit, allowance) {
  const declarations = kind => [...wit.matchAll(new RegExp(`^  ${kind} (.+)$`, 'gm'))]
    .map(match => match[1].replace(/;$/, '').split(': ', 1)[0]);
  assert.deepEqual(declarations('import').sort(), [...allowance.imports].sort(), 'Component imports differ from owner allowance');
  assert.deepEqual(declarations('export'), [allowance.entryPoint.split('#')[0]], 'Component must export only the owner handler');
}

export function componentManifest(bytes, record) {
  const config = Buffer.from(JSON.stringify({ ...record, artifactId: sha256(bytes), ociDigest: null }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.falcone.python-component.v1',
    config: { mediaType: 'application/vnd.falcone.build-record.v1+json', digest: sha256(config), size: config.length },
    layers: [{ mediaType: 'application/wasm', digest: sha256(bytes), size: bytes.length,
      annotations: { 'org.opencontainers.image.title': 'component.wasm' } }],
    annotations: {
      'org.opencontainers.image.source': 'https://github.com/gntik-ai/falcone',
      'org.opencontainers.image.revision': record.ci.commit,
      'io.falcone.artifact-id': sha256(bytes),
      'io.falcone.fixture-commit': record.fixture.commit,
      'io.falcone.componentize-py': record.compiler.version,
      'io.falcone.ci-run': record.ci.url,
    } }));
  return { config, manifest, digest: sha256(manifest) };
}
