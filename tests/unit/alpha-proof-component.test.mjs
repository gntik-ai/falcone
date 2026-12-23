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
    recipeCommit: allowance.compiler.recipeCommit, ownerCommit: readPythonOwnerImport().provenance.commit,
    entryPoint: allowance.entryPoint, wrapper: { originalEntryPoint: 'handle', digest: fixture.record.inputs['component/app.py'] },
  });
  const payload = deriveAlphaProofComponent(pulled.record, pulled.bytes, pulled);
  assert.deepEqual(payload, deriveAlphaProofComponent(pulled.record, pulled.bytes, pulled));
  assert.deepEqual(payload.manifest.budgets, { fuel: 100000000, timeoutMs: 120000, memoryBytes: 268435456, maxHostCalls: 1 });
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

test('derived build evidence passes the real migration evidence check', async () => {
  const { migratePythonWorkspace } = await import('../../scripts/lib/migrate-python-workspace.mjs');
  const { readPythonOwnerImport: loadOwner } = await import('../../apps/control-plane/python-wasm-preflight.mjs');
  const fixture = recordedComponent();
  const pulled = await pullAlphaProofComponent(fixture.digest, fixture.request);
  const owner = loadOwner();
  const build = deriveAlphaProofBuild(pulled.record, pulled.bytes);
  assert.equal(build.recipeCommit, owner.allowance.compiler.recipeCommit);
  assert.equal(build.ownerCommit, owner.provenance.commit);
  const { createHash } = await import('node:crypto');
  const source = 'def handle(event):\n    return event\n';
  const fn = { resource_id: 'fn', runtime: 'python:3.12', source_code: source };
  const adapters = { list: async () => [fn], selection: async () => ({ backend: 'knative', generation: 1 }), busy: async () => false,
    component: async () => ({ sourceDigest: `sha256:${createHash('sha256').update(source).digest('hex')}`, build,
      allowance: { ...owner.allowance, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files } }),
    ready: async () => false };
  // Test clock inside the owner's window; the production window is not touched.
  const inWindow = () => new Date(`${owner.allowance.windowStart}`);
  const env = { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'fn' };
  const run = async buildOverride => {
    const adapters = { list: async () => [fn], selection: async () => ({ backend: 'knative', generation: 1 }), busy: async () => false,
      component: async () => ({ sourceDigest: `sha256:${createHash('sha256').update(source).digest('hex')}`, build: buildOverride,
        allowance: { ...owner.allowance, sourceCommit: owner.provenance.commit, importedDigests: owner.provenance.files } }),
      ready: async () => false };
    const report = await migratePythonWorkspace({ tenantId: 't', workspaceId: 'w', idle: true }, adapters,
      { env, clock: inWindow, loadOwner: () => owner });
    return report.functions.flatMap(row => row.diagnostics).concat(report.diagnostics);
  };
  const ok = await run(build);
  assert.equal(ok.includes('OUTSIDE_ALPHA_WINDOW'), false, JSON.stringify(ok));
  assert.ok(ok.includes('WORKER_NOT_READY'), JSON.stringify(ok));
  assert.equal(ok.includes('COMPONENT_BUILD_EVIDENCE_MISMATCH'), false);
  for (const field of ['recipeCommit', 'ownerCommit']) {
    const { [field]: _removed, ...partial } = build;
    assert.ok((await run(partial)).includes('COMPONENT_BUILD_EVIDENCE_MISMATCH'), field);
  }
});
