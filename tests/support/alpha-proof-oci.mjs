import { readRecord, componentManifest, sha256 } from '../../scripts/lib/python-alpha-component.mjs';

// Reproduce #2220's published config shape from its committed record; CI values and bytes are synthetic.
export function recordedComponent() {
  const bytes = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);
  const record = { ...readRecord(), status: 'validated-unpublished', artifactId: sha256(bytes), componentSize: bytes.length,
    ci: { commit: 'a'.repeat(40), url: 'https://github.com/gntik-ai/falcone/actions/runs/2220', attempt: '1' }, validation: 'passed' };
  const packed = componentManifest(bytes, record);
  return { ...packed, bytes, record, request: async url => {
    if (String(url).includes('/token?')) return { ok: true, json: async () => ({ token: 'anonymous-pull' }) };
    const value = String(url).includes('/manifests/') ? packed.manifest : String(url).endsWith(sha256(packed.config)) ? packed.config : bytes;
    return { ok: true, arrayBuffer: async () => value };
  } };
}
