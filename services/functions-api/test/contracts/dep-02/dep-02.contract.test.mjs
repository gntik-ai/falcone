import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';
import { producerAccepts, consumerDecision, revisionIdentity, contentDigest } from '../../../../../docs/contracts/serverless/pool-desired-state/reference.mjs';

const root = new URL('../../../../../', import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const contracts = 'docs/contracts/serverless/';
const revisions = read(`${contracts}revision-record/fixtures.v2.json`);
const pools = read(`${contracts}pool-desired-state/fixtures.v1.json`);
for (const [directory, version, fixtures] of [
  ['revision-record', 'v2', revisions], ['pool-desired-state', 'v1', pools]
]) {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(read(`${contracts}${directory}/${directory}.${version}.schema.json`));
  for (const [group, expected] of [['valid', true], ['invalid', false]]) {
    for (const [name, fixture] of Object.entries(fixtures[group])) {
      test(`${directory} ${version} ${group}: ${name}`, () => {
        assert.equal(validate(fixture), expected, JSON.stringify(validate.errors));
      });
    }
  }
  if (fixtures.identity_pairs) {
    for (const [field, [before, after]] of Object.entries(fixtures.identity_pairs)) {
      test(`revision identity changes with ${field}`, () => {
        assert.ok(validate(before));
        assert.ok(validate(after));
        assert.deepEqual(Object.keys(before).filter(key => contentDigest(before[key]) !== contentDigest(after[key])), [field === 'catalog_base_digest' ? 'base' : field]);
        assert.notEqual(revisionIdentity(before), revisionIdentity(after));
      });
    }
  }
}

test('published predecessor and new contract artifacts match their immutable hashes', () => {
  const manifest = read(`${contracts}dep-02.manifest.json`);
  assert.equal(manifest.predecessor.commit, '8f026197c56f253c9af9270ca6b972ad48e61abb');
  for (const artifacts of [manifest.predecessor.artifacts, manifest.artifacts]) {
    for (const [path, hash] of Object.entries(artifacts)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex'), hash, path);
    }
  }
});

test('producer fences both generations and advances only changed sections by one', () => {
  const current = pools.valid.pool;
  for (const configChanged of [false, true]) for (const routingChanged of [false, true]) {
    for (const configStep of [-1, 0, 1, 2]) for (const routingStep of [-1, 0, 1, 2]) {
      const next = structuredClone(current);
      if (configChanged) next.config.profile = 'large';
      if (routingChanged) next.routing.revisions = [];
      next.config_generation += configStep;
      next.routing_generation += routingStep;
      for (const configExpected of [0, 1, 2]) for (const routingExpected of [0, 1, 2]) {
        assert.equal(producerAccepts(current, next, { config_generation: configExpected, routing_generation: routingExpected }),
          configExpected === 1 && routingExpected === 1 && configStep === Number(configChanged) && routingStep === Number(routingChanged));
      }
    }
  }
});

test('consumer rejects either stale section, checks equal content, and otherwise applies', () => {
  const current = pools.valid.pool;
  for (const config of [0, 1, 2]) for (const routing of [0, 1, 2]) for (const changed of [false, true]) {
    const next = { ...structuredClone(current), config_generation: config, routing_generation: routing };
    if (changed) next.config.profile = 'large';
    assert.equal(consumerDecision(current, next), config < 1 || routing < 1 ? 'reject'
      : config === 1 && routing === 1 ? changed ? 'reject' : 'noop' : 'apply');
  }
  const reordered = Object.fromEntries(Object.entries(current).reverse());
  assert.equal(consumerDecision(current, reordered), 'noop');
});
