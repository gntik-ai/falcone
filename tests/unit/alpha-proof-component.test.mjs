import { validateRuntimeManifest } from '../../apps/control-plane/revision-runtime-manifest.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { pullAlphaProofComponent, deriveAlphaProofBuild, deriveAlphaProofComponent } from '../../scripts/lib/alpha-proof-component.mjs';
import { recordedComponent } from '../support/alpha-proof-oci.mjs';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';

test('recorded OCI build config derives deterministic build evidence and the approved json-transform runtime policy', async () => {
  const fixture = recordedComponent();
  const pulled = await pullAlphaProofComponent(fixture.digest, fixture.request);
  const { allowance, matrix } = readPythonOwnerImport();
  assert.deepEqual(deriveAlphaProofBuild(pulled.record, pulled.bytes), {
    profile: matrix.profiles.python.id, compilerImage: allowance.compiler.image,
    componentizePy: allowance.componentizePy, cpython: allowance.cpython, wasmtimeVersion: matrix.profiles.python.wasmtimeVersion,
    entryPoint: allowance.entryPoint, wrapper: { originalEntryPoint: 'handle', digest: fixture.record.inputs['component/app.py'] },
  });
  const payload = deriveAlphaProofComponent(pulled.record, pulled.bytes, pulled);
  assert.deepEqual(payload, deriveAlphaProofComponent(pulled.record, pulled.bytes, pulled));
  assert.deepEqual(payload.manifest.budgets, { fuel: 100000000, timeoutMs: 30000, memoryBytes: 268435456, maxHostCalls: 1 });
  assert.deepEqual(payload.manifest.effectiveConfiguration, {});
  assert.deepEqual(payload.manifest.grants, [
    { family: 'storage', interface: 'falcone:host/storage@0.2.0', scope: { prefixes: ['alpha-proofs/json-transform'] } },
    { family: 'http', interface: 'falcone:host/http@0.2.0', scope: { hosts: ['json-transform.invalid'] } },
    { family: 'event', interface: 'falcone:host/events@0.2.0', scope: { topics: ['alpha-json-transform'] } },
    { family: 'workflow', interface: 'falcone:host/workflows@0.2.0', scope: { targets: ['alpha-json-transform'] } },
  ]);
  assert.deepEqual(payload.manifest.sbom, { ref: `oci://ghcr.io/gntik-ai/in-falcone-fn-runtime@${fixture.digest}#config`, digest: pulled.configDigest });
  assert.equal(payload.sourceDigest, fixture.record.sourceDigest);
  assert.equal(payload.componentBase64, fixture.bytes.toString('base64'));
  assert.deepEqual(payload.manifest.imports, allowance.imports);
  validateRuntimeManifest({ artifact_digest: payload.artifactDigest }, payload.manifest);
});

for (const kind of ['MANIFEST', 'CONFIG', 'LAYER']) {
  test(`OCI pull refuses ${kind.toLowerCase()} digest mismatches`, async () => {
    const fixture = recordedComponent(); let index = 0;
    const request = async (url, options) => {
      const response = await fixture.request(url, options);
      if (String(url).includes('/token?')) return response;
      const current = ['MANIFEST', 'CONFIG', 'LAYER'][index++];
      return current === kind ? { ok: true, arrayBuffer: async () => Buffer.from('tampered') } : response;
    };
    await assert.rejects(pullAlphaProofComponent(fixture.digest, request), new RegExp(`ALPHA_PROOF_${kind}_DIGEST_MISMATCH`));
  });
}
