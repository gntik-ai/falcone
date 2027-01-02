import { fixture, hash } from './python-component.mjs';
import { languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';

// The shape of go_builder.py at the pinned owner commit: no language or engine claim, type-checked,
// and only the imports the component uses.
export function goFixture(bytes) {
  const payload = fixture(bytes);
  const { profile, allowance } = languageForBuild('go');
  payload.profile = 'go';
  payload.build = { profile: profile.id, compiler: structuredClone(allowance.compiler),
    wasmtimeVersion: profile.wasmtimeVersion, entryPoint: allowance.entryPoint, typeChecked: true, wasmTools: '1.258.3',
    wrapper: { originalEntryPoint: 'Main', digest: hash('wrapper') } };
  Object.assign(payload.manifest, { engineVersion: profile.wasmtimeVersion, languageProfile: { name: 'go', version: profile.toolchainVersion }, wasiVersion: profile.wasiVersion,
    imports: ['falcone:host/cancellation@0.2.0', 'falcone:host/logging@0.2.0', 'wasi:random/random@0.2.0'] });
  return payload;
}
