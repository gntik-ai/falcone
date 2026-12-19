import { createHash, generateKeyPairSync } from 'node:crypto';
import { readPythonOwnerImport } from '../../apps/control-plane/python-wasm-preflight.mjs';
export const signingKeys = generateKeyPairSync('ed25519');
export const readSigningKey = async () => signingKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
export const hash = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export const scope = { tenant_id: 'tenant', workspace_id: 'workspace', function_id: 'python-fn' };
export const source = 'def handle(params):\n    return params\n';
export const clock = () => new Date('2027-01-15T00:00:00Z');
export const env = { FUNCTIONS_INSTALLATION_SCOPE: 'non-production', FUNCTIONS_NATIVE_ALPHA: 'true',
  FUNCTIONS_NATIVE_SIGNING_KEY_PATH: '/mounted/operator.pem', FUNCTIONS_NATIVE_SIGNING_KEY_ID: 'operator',
  FUNCTIONS_NATIVE_SIGNING_BUILDER: 'alpha-operator', FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'python-fn', FUNCTIONS_NATIVE_WORKER_SUBJECT: 'worker' };
export const worker = { sub: 'worker', isServiceAccount: true, tenantId: 'tenant', workspaceId: 'workspace' };
export function fixture(bytes = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0])) {
  const { matrix, allowance: a } = readPythonOwnerImport();
  const p = matrix.profiles.python;
  const artifactDigest = hash(bytes);
  return { runtimeMode: 'wasm', profile: 'python', componentBase64: bytes.toString('base64'), artifactDigest,
    sourceDigest: hash(source), build: { profile: p.id, compilerImage: a.compiler.image,
      componentizePy: a.componentizePy, cpython: a.cpython, wasmtimeVersion: p.wasmtimeVersion,
      entryPoint: a.entryPoint, wrapper: null },
    manifest: { manifestVersion: '1', artifactDigest, languageProfile: { name: 'python', version: p.toolchainVersion },
      engineVersion: p.wasmtimeVersion, wasiVersion: p.wasiVersion, interfaceVersion: '0.2.0', imports: a.imports,
      budgets: { fuel: 1000000, memoryBytes: 268435456, timeoutMs: 1000, maxHostCalls: 10 },
      grants: [
        { family: 'storage', interface: a.imports[0], scope: { prefixes: ['alpha/'] } },
        { family: 'http', interface: a.imports[1], scope: { hosts: ['example.com'] } },
        { family: 'event', interface: a.imports[2], scope: { topics: ['alpha-test'] } },
        { family: 'workflow', interface: a.imports[3], scope: { targets: ['alpha-test'] } },
      ], effectiveConfiguration: {}, provenance: { ref: 'operator-build', digest: hash('evidence') },
      sbom: { ref: 'operator-sbom', digest: hash('sbom') } } };
}
export function memoryObjects() {
  const entries = new Map();
  const writes = [];
  return { entries, writes, put: async (key, bytes) => { writes.push(key); entries.set(key, Buffer.from(bytes)); }, get: async key => {
    if (!entries.has(key)) throw Object.assign(new Error('not found'), { code: 'NoSuchKey' });
    return Buffer.from(entries.get(key));
  } };
}
