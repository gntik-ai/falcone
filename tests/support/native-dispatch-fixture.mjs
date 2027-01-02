import { readFileSync } from 'node:fs';
import { validateNativeResult } from '../../apps/control-plane/serverless-native-dispatch.mjs';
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
export const identity = { tokenUrl: 'https://identity.example.invalid/realms/platform-example/protocol/openid-connect/token', clientId: 'dispatcher',
  clientSecretFile: new URL('../../docs/contracts/serverless/dispatch-envelope/fixtures/wasm.internal.json', import.meta.url).pathname,
  audience: 'urn:worker' };
export const trustedIssuer = 'https://identity.example.invalid/realms/platform-example';
// Unsigned in-memory JWT: only the claims matter to the adapter's issuer check.
export const makeToken = (claims = {}) => ['{"alg":"none"}', JSON.stringify({ iss: trustedIssuer, aud: 'urn:worker', ...claims })]
  .map(part => Buffer.from(part).toString('base64url')).join('.') + '.sig';
export const testToken = makeToken();
export const tokenResponse = (claims) => Response.json({ access_token: claims ? makeToken(claims) : testToken, token_type: 'Bearer', expires_in: 60 });

// Worker request.failure envelope: identity echoes the request, including a refused engine.
export function workerEngineRefusal(request, httpStatus = 400, code = 'invalid_request') {
  const envelope = { ...workerResult(request), status: 'failure', class: 'non_retryable',
    result: { status: 400, code, message: 'Wrong engine',
      detail: { reason: 'engine_version_mismatch' }, retryable: false } };
  validateNativeResult(envelope, request);
  return Response.json(envelope, { status: httpStatus });
}
