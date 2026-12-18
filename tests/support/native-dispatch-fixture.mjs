import { readFileSync } from 'node:fs';
const fixture = JSON.parse(readFileSync(new URL('../../docs/contracts/serverless/dispatch-envelope/fixtures/wasm.internal.json', import.meta.url)));
export function nativeFixture() {
  const f = structuredClone(fixture);
  return {
    snapshot: { revision: f.revision, projection: f.verified_projection, selection_generation: 1 },
    context: { ...f.execute, credential: f.verified_identity },
    input: { parameters: { n: 21 } },
  };
}
export function workerResult(request, result = { statusCode: 200, body: { n: 42 } }) {
  const p = request.projection;
  return { version: '1', type: 'result', activation_id: request.activation_id, attempt_id: request.attempt_id,
    attempt_number: request.attempt_number, status: 'success', result, logs: [], identity: {
      function_revision: p.revision, runtime_mode: p.runtime_mode, artifact_digest: p.artifact_digest,
      wasmtime_version: p.engine_version, language_profile: p.language_profile, interface_version: p.interface_version,
      ...(p.base ? { base_digest: p.base.kind === 'byo' ? p.base.image_digest : p.base.digest } : {}),
    } };
}
// Existing public fixture bytes stand in for a mounted credential in controlled
// transport tests. No credential or token is written to disk.
export const identity = { tokenUrl: 'https://identity.example.invalid/token', clientId: 'dispatcher',
  clientSecretFile: new URL('../../docs/contracts/serverless/dispatch-envelope/fixtures/wasm.internal.json', import.meta.url).pathname,
  audience: 'urn:worker' };
export const tokenResponse = () => Response.json({ access_token: 'in-memory-test-token', token_type: 'Bearer', expires_in: 60 });
