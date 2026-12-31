import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const dist = resolve(new URL('../dist', import.meta.url).pathname);
test('route namespaces are lazy local chunks outside the static entry graph', () => {
  const manifest = JSON.parse(readFileSync(resolve(dist, '.vite/manifest.json'), 'utf8'));
  const entry = manifest['index.html'];
  assert.ok(entry?.isEntry);
  const eager = new Set();
  function visit(key) {
    if (eager.has(key)) return;
    eager.add(key);
    for (const dependency of manifest[key].imports ?? []) visit(dependency);
  }
  visit('index.html');
  const eagerCode = [...eager].map((key) => readFileSync(resolve(dist, manifest[key].file), 'utf8')).join('\n');
  for (const [namespace, spanish, english] of [
    ['welcome', 'Bienvenida', 'Welcome'], ['login', 'Acceso', 'Sign in'],
    ['recovery', 'Recupera el acceso a In Falcone Console', 'Recover access to In Falcone Console'], ['invitation', 'Aceptar invitación', 'Accept invitation'],
    ['signup', 'Crea tu acceso a In Falcone Console', 'Create your access to In Falcone Console'], ['pendingActivation', 'Tu registro está pendiente de activación', 'Your registration is pending activation'],
    ['overview', 'Vista general de la consola', 'Console overview'],
    ['pendingPage', 'Página pendiente', 'Page pending'], ['settings', 'Ajustes de consola', 'Console settings']
  ]) {
    const key = `src/pages/${namespace}.tsx`;
    assert.ok(manifest[key]?.isDynamicEntry, `${namespace} must be a dynamic entry`);
    assert.ok(!eager.has(key), `${namespace} must not be eagerly imported`);
    const code = readFileSync(resolve(dist, manifest[key].file), 'utf8');
    assert.ok(code.includes(spanish) && code.includes(english), `${namespace} bundles both local translations`);
    // The shell also uses Consola/Console, so test unique route titles separately.
    if (namespace !== 'dashboard') {
      assert.ok(!eagerCode.includes(`title:${JSON.stringify(spanish)}`), `${namespace} Spanish resource leaked into entry`);
      assert.ok(!eagerCode.includes(`title:${JSON.stringify(english)}`), `${namespace} English resource leaked into entry`);
    }
  }
});
