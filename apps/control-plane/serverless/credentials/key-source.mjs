import { readFile } from 'node:fs/promises';
import { createPrivateKey } from 'node:crypto';

// Read the existing External Secrets delivery mount. This source neither logs
// into OpenBao nor provisions or changes Kubernetes Secrets.
export function createMountedKeySource({ kid, path } = {}) {
  return Object.freeze({
    async getSigningKey() {
      let bytes;
      try {
        bytes = await readFile(path);
        const key = createPrivateKey(bytes);
        if (key.asymmetricKeyType !== 'ed25519') throw new Error('Unsupported key');
        return { kid, key };
      } catch {
        throw new Error('Signing key unavailable');
      } finally {
        bytes?.fill(0);
      }
    },
  });
}
