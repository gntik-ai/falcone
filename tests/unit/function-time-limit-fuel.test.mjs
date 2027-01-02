import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { FN_HANDLERS } from '../../apps/control-plane/fn-handlers.mjs';
import { nativeFixture, workerResult, tokenResponse, identity } from '../support/native-dispatch-fixture.mjs';

// Issue #2508: the time limit decides how long a Function may compute, so the fuel sent to the
// worker must follow the time limit and not stay at the revision's fixed budget.
test('a Function with a 60 second time limit is sent to the worker with fuel for 60 seconds', async t => {
  const { snapshot } = nativeFixture();
  const { projection } = snapshot;
  const record = { ...snapshot.revision, artifact_digest: projection.artifact_digest };
  // The revision as deployed: the fixed Python and JavaScript budget and the normal limits.
  const manifest = { manifestVersion: '1', artifactDigest: record.artifact_digest,
    languageProfile: projection.language_profile, engineVersion: projection.engine_version,
    wasiVersion: projection.wasi_version, interfaceVersion: projection.interface_version,
    imports: [], grants: [], budgets: { fuel: 100000000, memoryBytes: 256 * 1048576, timeoutMs: 60000, maxHostCalls: 10 },
    effectiveConfiguration: {}, provenance: { ref: 'artifact://provenance', digest: record.artifact_digest },
    sbom: { ref: 'artifact://sbom', digest: record.artifact_digest } };
  const row = { resource_id: record.function_id, tenant_id: record.tenant_id, workspace_id: record.workspace_id,
    timeout_ms: 60000, memory_mb: 256, plain_settings: {} };

  const query = async sql => {
    if (sql.includes('FROM function_backend_selections')) return { rows: [{ backend: 'native', generation: 1, target_mode: 'wasm' }] };
    if (sql.includes('FROM function_route_generations')) {
      return { rows: [{ generation: 1, targets: [{ revision_id: record.revision_id, weight: 100 }] }] };
    }
    if (sql.includes('FROM function_revisions')) return { rows: [{ record, runtime_manifest: manifest }] };
    return { rows: [] };
  };
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === identity.tokenUrl) return tokenResponse();
    const request = JSON.parse(options.body);
    sent.push(request);
    return Response.json(workerResult(request));
  });
  const { privateKey } = generateKeyPairSync('ed25519');
  const ctx = {
    env: { FUNCTIONS_NATIVE_ALPHA: 'true', FUNCTIONS_INSTALLATION_SCOPE: 'non-production',
      FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: row.resource_id, NATIVE_WORKER_URL: 'http://worker/execute',
      NATIVE_DISPATCHER_TOKEN_URL: identity.tokenUrl, NATIVE_DISPATCHER_CLIENT_ID: identity.clientId,
      NATIVE_DISPATCHER_SECRET_FILE: identity.clientSecretFile, NATIVE_WORKER_AUDIENCE: identity.audience,
      NATIVE_ADMISSION_AUDIENCE: 'urn:admission', NATIVE_OCI_SHIM_AUDIENCE: 'urn:oci-shim',
      NATIVE_IMAGE_INTAKE_AUDIENCE: 'urn:image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'urn:image-assembler',
      NATIVE_EXECUTION_KEY_ID: 'test-key', NATIVE_EXECUTION_KEY_PATH: '/unused/test-key',
      NATIVE_EXECUTION_POOL_PROFILE: 'test-pool', NATIVE_EXECUTION_MAX_LIFETIME_SECONDS: '60' },
    pool: { query, connect: async () => ({ query, release() {} }) },
    identity: { tenantId: row.tenant_id, workspaceId: row.workspace_id, workspaceIds: [row.workspace_id],
      sub: 'developer', roles: ['workspace_owner'] },
    params: { actionId: row.resource_id }, body: { parameters: { n: 100000 } },
    nativeExecutionKeySource: { getSigningKey: async () => ({ kid: 'test-key', key: privateKey }) },
    knativeRuntime: { functionsEnabled: true, status: () => ({}), canServeWorkloads: () => true },
    store: { getFnAction: async () => row, insertFnActivation: async () => {} },
  };

  const response = await FN_HANDLERS.fnInvoke(ctx);

  assert.equal(response.body.status, 'completed', JSON.stringify(response.body));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].projection.budgets.timeout_ms, 60000);
  assert.equal(sent[0].projection.budgets.fuel, 60 * 2_000_000_000,
    'the fuel must cover the 60 second time limit (2000000000 per second), not the fixed budget of the revision');
});
