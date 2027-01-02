import { fixture, hash } from './python-component.mjs';
import { languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';

export function javascriptFixture(language = 'javascript', bytes, entrypoint = 'handle') {
  const payload = fixture(bytes);
  const { profile, allowance } = languageForBuild(language);
  payload.profile = 'javascript';
  payload.build = { profile: profile.id, language, engine: allowance.engine, compiler: structuredClone(allowance.compiler),
    wasmtimeVersion: profile.wasmtimeVersion, entryPoint: allowance.entryPoint, typeChecked: false, wasmTools: '1.240.0',
    wrapper: { originalEntryPoint: entrypoint, digest: hash('wrapper') } };
  Object.assign(payload.manifest, { engineVersion: profile.wasmtimeVersion, imports: [...allowance.imports], languageProfile: { name: 'javascript', version: profile.toolchainVersion }, wasiVersion: profile.wasiVersion });
  return payload;
}
