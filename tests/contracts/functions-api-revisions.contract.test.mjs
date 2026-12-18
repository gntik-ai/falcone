import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import { fixtures, inputs, memoryRevisions } from '../../apps/control-plane/test/revisions/support.mjs';

const apiContract = YAML.parse(readFileSync(new URL('../../docs/contracts/serverless/functions-api/openapi.v1.yaml', import.meta.url), 'utf8'));
const properties = apiContract.components.schemas.FunctionActionExecutionConfiguration.properties;
const validateBase = new Ajv2020({ strict: false }).compile(properties.base);
const validateMode = new Ajv2020({ strict: false }).compile(properties.runtimeMode);

for (const [name, fixture] of Object.entries(fixtures.valid)) {
  test(`Functions API revisions retain all pinned v2 ${name} references`, async () => {
    const api = memoryRevisions();
    const input = inputs(fixture);
    // The API contract requires a SemVer catalog version; v2's fixture uses shorthand.
    if (input.base.kind === 'catalog') input.base.id = 'standard@1.0.0';
    const first = await api.deploy(fixture, input);
    assert.equal(validateBase(first.base), true, JSON.stringify(validateBase.errors));
    assert.equal(validateMode(first.runtime_mode), true);
    await api.deploy(fixture, { ...inputs(fixture), sbom_ref: 'artifact://sbom/new', provenance_ref: 'artifact://provenance/new' });
    await assert.rejects(api.update(fixture, first.revision_id, { base: {} }), { code: 'IMMUTABLE_REVISION' });
    assert.deepEqual(await api.get(fixture, first.revision_id), first);
    for (const field of ['base', 'artifact_digest', 'sbom_ref', 'provenance_ref', 'function_image_digest', 'runtime_mode']) {
      assert.deepEqual(first[field], input[field]);
    }
    for (const field of ['runtime_mode', 'artifact_digest', 'sbom_ref', 'provenance_ref', ...(fixture.runtime_mode === 'oci' ? ['function_image_digest'] : [])]) {
      const invalid = inputs(fixture);
      delete invalid[field];
      await assert.rejects(api.deploy(fixture, invalid), { code: 'INVALID_REVISION' });
    }
  });
}
