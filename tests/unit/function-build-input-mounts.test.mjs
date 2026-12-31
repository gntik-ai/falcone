// Issue #2331: a ConfigMap mounted as a folder shows its files as symbolic links (source.py -> ..data/source.py),
// and the builder opens its input with O_NOFOLLOW. Each input must be mounted as its own subPath to be a regular file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJobConfig, createBuildJob } from '../../apps/control-plane/function-builds/job.mjs';
import { FUNCTION_LANGUAGES, languageForBuild } from '../../apps/control-plane/function-builds/languages.mjs';

// The languages a Function can be built from source in.
const LANGUAGES = FUNCTION_LANGUAGES.map(language => language.builderLanguage);

const config = buildJobConfig({
  FUNCTIONS_BUILD_NAMESPACE: 'fn-builds',
  FUNCTIONS_BUILDER_IMAGE: `registry.example/falcone/builder@sha256:${'a'.repeat(64)}`,
  FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'http://127.0.0.1:1',
}, 'CA');

// Returns the Job and the ConfigMap exactly as the control plane sends them to Kubernetes.
async function createdObjects(language, environment) {
  const sent = {};
  const request = async (method, path, body) => {
    sent[body.kind] = body;
    return { status: 201, body: { ...body, metadata: { ...body.metadata, uid: 'job-uid' } } };
  };
  const build = { environment, build_id: 'bld_0123456789abcdef01234567', language, entrypoint: 'main', source_digest: `sha256:${'b'.repeat(64)}` };
  await createBuildJob(request, build, 'def main(args):\n    return args\n', 'one-time-token', config);
  return sent;
}

for (const language of LANGUAGES) {
  test(`the ${language} build container gets each input as a regular read-only file, not a ConfigMap folder at /in`, async () => {
    const { Job, ConfigMap } = await createdObjects(language);
    const pod = Job.spec.template.spec;
    const [build] = pod.initContainers;
    // Everything in the ConfigMap except the upload CA is builder input: request.json and the source file.
    const inputs = Object.keys(ConfigMap.data).filter(key => key !== 'ca.crt').sort();
    assert.deepEqual(inputs, ['request.json', languageForBuild(language).sourceFile].sort(), `unexpected builder inputs: ${inputs}`);

    const folderMounts = build.volumeMounts.filter(mount => mount.mountPath.replace(/\/+$/, '') === '/in');
    assert.deepEqual(folderMounts, [],
      'the ConfigMap folder is mounted at /in, so Kubernetes shows the inputs as symbolic links and the builder answers "Invalid build input"');

    for (const file of inputs) {
      const mount = build.volumeMounts.find(candidate => candidate.mountPath === `/in/${file}`);
      assert.ok(mount, `/in/${file} has no mount of its own`);
      assert.equal(mount.readOnly, true, `/in/${file} must be read-only`);
      assert.ok(mount.subPath, `/in/${file} must be mounted by subPath`);
      const volume = pod.volumes.find(candidate => candidate.name === mount.name);
      assert.equal(volume?.configMap?.name, ConfigMap.metadata.name, `/in/${file} must come from the build's ConfigMap`);
      const item = volume.configMap.items
        ? volume.configMap.items.find(candidate => candidate.path === mount.subPath)
        : { key: mount.subPath };
      assert.equal(item?.key, file, `the subPath of /in/${file} must select the ConfigMap key ${file}`);
    }
  });
}

for (const language of LANGUAGES) test(`${language} request.json preserves maximum settings with JSON expansion`, async () => {
  const { nativeFunctionSettings } = await import('../../apps/control-plane/native-function-settings.mjs');
  const environment = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`Setting_${index}`, '\u0001'.repeat(512)]));
  const settings = nativeFunctionSettings({ environment });
  const { ConfigMap } = await createdObjects(language, settings.environment);
  const request = ConfigMap.data['request.json'];
  assert.ok(Buffer.byteLength(request) > 16 * 1024);
  assert.ok(Buffer.byteLength(request) < 128 * 1024);
  assert.deepEqual(JSON.parse(request).environment, environment);
});

for (const name of ['python', 'javascript', 'typescript']) test(`${name} upload budgets distinguish exact HTTP helper imports`, async () => {
  const { builtFunctionPolicy } = await import('../../apps/control-plane/function-builds/upload.mjs');
  const language = languageForBuild(name);
  const imports = [...language.allowance.sourceImports, ...language.allowance.httpHelperImports];
  assert.equal(builtFunctionPolicy({ language: name }, imports).budgets.maxHostCalls, 1044);
  assert.equal(builtFunctionPolicy({ language: name }, language.allowance.imports).budgets.maxHostCalls, 1024);
  assert.equal(builtFunctionPolicy({ language: name }, [...imports, imports[0]]).budgets.maxHostCalls, 1024);
});
