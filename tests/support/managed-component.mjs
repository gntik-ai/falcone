import { fixture, hash } from './python-component.mjs';
import { languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';

// Match the Java and .NET builder records at the pinned owner commit.
export function managedFixture(language, bytes) {
  const payload = fixture(bytes);
  const { profile, allowance, entryPoint } = languageForBuild(language);
  payload.profile = language;
  payload.build = { profile: profile.id, compiler: structuredClone(allowance.compiler),
    wasmtimeVersion: profile.wasmtimeVersion, entryPoint: allowance.entryPoint, typeChecked: true,
    wasmTools: language === 'java' ? '1.240.0' : '1.258.3',
    wrapper: { originalEntryPoint: entryPoint, digest: hash('wrapper') } };
  if (language === 'java') Object.assign(payload.build, { language, engine: allowance.engine, javascriptProfile: allowance.javascriptProfile });
  Object.assign(payload.manifest, { engineVersion: profile.wasmtimeVersion, languageProfile: { name: language, version: profile.toolchainVersion }, wasiVersion: profile.wasiVersion,
    imports: language === 'java' ? [...allowance.imports] : ['falcone:host/logging@0.2.0', 'wasi:random/random@0.2.0'] });
  return payload;
}
