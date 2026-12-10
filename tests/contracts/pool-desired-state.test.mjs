import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const document = readFileSync(new URL('../../docs/contracts/pool-desired-state.md', import.meta.url), 'utf8');
const blocks = [...document.matchAll(/^```json\r?\n([\s\S]*?)^```$/gm)];
assert.equal(blocks.length, 1, 'Expected one fenced JSON block');
const { schema, example } = JSON.parse(blocks[0][1]);
const validate = new Ajv2020({ allErrors: true }).compile(schema);

const commonFields = [
  'pool_id', 'tenant_id', 'workspace_id', 'namespace', 'worker_image', 'profile',
  'per_replica_capacity', 'execution_budget', 'drain_budget', 'generation',
  'change_seq', 'lifecycle', 'cleanup_obligation_ids', 'runtime_mode',
];
const ociFields = [
  'revision_id', 'function_image', 'base', 'container_contract_version', 'pod_resource_budget',
];
const ruleIds = [
  'PDS-AUTH-AUD', 'PDS-SCOPE-NS', 'PDS-GEN-MONO', 'PDS-TX-ATOMIC',
  'PDS-CURSOR', 'PDS-RELIST', 'PDS-MODE',
];
const errorCodes = ['401', '403', '404', '410'];

function missingRequirements(markdown) {
  const documentedRules = new Set(
    [...markdown.matchAll(/^(?:- )?\*\*(PDS-[A-Z-]+)\*\*/gm)].map((match) => match[1]),
  );
  const documentedCodes = new Set(
    [...markdown.matchAll(/^\| (\d{3}) \|/gm)].map((match) => match[1]),
  );
  return [
    ...ruleIds.filter((id) => !documentedRules.has(id)),
    ...errorCodes.filter((code) => !documentedCodes.has(code)),
  ];
}

function withoutField(pool, field) {
  const copy = { ...pool };
  delete copy[field];
  return copy;
}

const wasm = { ...example, runtime_mode: 'wasm' };
for (const field of ociFields) {
  delete wasm[field];
}
const byo = {
  ...example,
  base: {
    kind: 'byo',
    image_digest: example.base.digest,
    signer_identity: 'example-signer',
    attestation_ref: 'example-attestation',
  },
};

test('documents the v1 transport, authorization, ordering and recovery requirements', () => {
  assert.match(document, /^# ctr-pool-desired-state v1$/m);
  assert.match(document, /^\| id \| ctr-pool-desired-state \|$/m);
  assert.match(document, /^\| version \| 1 \|$/m);
  for (const path of ['/internal/v1/pool-desired-state', '/internal/v1/pool-desired-state/{pool_id}']) {
    assert.ok(document.includes('`GET ' + path + '`'), path);
  }
  assert.match(document, /Keycloak service-identity bearer token/);
  assert.deepEqual(missingRequirements(document), []);
  const cursorRule = document.split('**PDS-CURSOR**')[1].split('**PDS-RELIST**')[0];
  for (const phrase of ['collection-wide sequence', 'ascending order', 'commit-safe watermark']) {
    assert.ok(cursorRule.includes(phrase), phrase);
  }
});

test('reports each missing rule ID and HTTP status', () => {
  for (const id of ruleIds) {
    assert.deepEqual(missingRequirements(document.replaceAll(id, '')), [id]);
  }
  for (const code of errorCodes) {
    assert.deepEqual(missingRequirements(document.replaceAll(code, '')), [code]);
  }
});

test('validates the canonical OCI example, BYO base and WASM pool', () => {
  assert.equal(example.runtime_mode, 'oci');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.profile.enum, ['interactive', 'analysis']);
  assert.deepEqual(schema.properties.runtime_mode.enum, ['wasm', 'oci']);
  for (const pool of [example, byo, wasm]) {
    assert.ok(validate(pool), JSON.stringify(validate.errors));
  }
});

test('rejects every missing required pool field', () => {
  for (const field of commonFields) {
    for (const pool of [example, wasm]) {
      assert.equal(validate(withoutField(pool, field)), false, `${pool.runtime_mode} missing ${field}`);
    }
  }
  for (const field of ociFields) {
    assert.equal(validate(withoutField(example, field)), false, `OCI missing ${field}`);
    assert.equal(validate({ ...wasm, [field]: example[field] }), false, `WASM with ${field}`);
  }
});

test('rejects scaler-owned fields in both modes', () => {
  for (const pool of [example, wasm]) {
    for (const field of ['replicas', 'minReplicas', 'maxReplicas']) {
      assert.equal(validate({ ...pool, [field]: 1 }), false, `${pool.runtime_mode} with ${field}`);
    }
  }
});

test('rejects unknown enum values, tag-only images and incomplete BYO bases', () => {
  const invalidFields = {
    lifecycle: 'unknown',
    profile: 'unknown',
    runtime_mode: 'unknown',
    worker_image: 'mirror.example.invalid/falcone/oci-shim:latest',
    function_image: 'mirror.example.invalid/tenant-demo/function:latest',
    base: { ...example.base, kind: 'unknown' },
  };
  for (const [field, value] of Object.entries(invalidFields)) {
    assert.equal(validate({ ...example, [field]: value }), false, field);
  }
  assert.equal(validate({ ...byo, base: withoutField(byo.base, 'signer_identity') }), false);
});
