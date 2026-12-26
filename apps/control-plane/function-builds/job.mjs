import { languageForBuild } from './languages.mjs';
import { isIP } from 'node:net';
import { BUILD_DEADLINE_SECONDS, jobNameFor } from './store.mjs';

const enc = value => encodeURIComponent(String(value));
const NON_ROOT_USER = 65532;
const LABEL = 'falcone.io/function-build';

// The Job runs two containers one after the other: `build` (init container, no network credentials,
// no token) and `upload` (the only container that mounts the one-time token). Nothing here carries
// a service-account token, a writable root file system, a capability or an unconfined seccomp profile.
const containerSecurity = Object.freeze({
  allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true,
  runAsUser: NON_ROOT_USER, runAsGroup: NON_ROOT_USER,
  capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' },
});
const buildResources = Object.freeze({
  requests: { cpu: '500m', memory: '1Gi', 'ephemeral-storage': '1Gi' },
  limits: { cpu: '2', memory: '4Gi', 'ephemeral-storage': '3Gi' },
});
const uploadResources = Object.freeze({
  requests: { cpu: '50m', memory: '64Mi', 'ephemeral-storage': '32Mi' },
  limits: { cpu: '200m', memory: '128Mi', 'ephemeral-storage': '64Mi' },
});

export function buildJobConfig(env = process.env, caPem = env.FUNCTIONS_BUILD_UPLOAD_CA_PEM) {
  const namespace = env.FUNCTIONS_BUILD_NAMESPACE;
  const image = env.FUNCTIONS_BUILDER_IMAGE;
  const uploadBase = env.FUNCTIONS_BUILD_UPLOAD_URL_BASE;
  if (!namespace || !image || !uploadBase) {
    throw Object.assign(new Error('FUNCTIONS_BUILD_NAMESPACE, FUNCTIONS_BUILDER_IMAGE and FUNCTIONS_BUILD_UPLOAD_URL_BASE are required'), { code: 'BUILD_CONFIG_MISSING' });
  }
  // The builder image is pinned by digest; a mutable tag would make builds unrepeatable.
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) {
    throw Object.assign(new Error('FUNCTIONS_BUILDER_IMAGE must be pinned by digest'), { code: 'BUILD_CONFIG_INVALID' });
  }
  const config = { namespace, image, uploadBase: uploadBase.replace(/\/+$/, ''), caPem: caPem ?? null };
  // Optional: lets a pod without DNS reach the upload host. The URL keeps its host name, so TLS still checks it.
  const hostIp = env.FUNCTIONS_BUILD_UPLOAD_HOST_IP;
  if (hostIp !== undefined && hostIp !== '') {
    let hostname;
    try { hostname = new URL(config.uploadBase).hostname; } catch { hostname = ''; }
    if (typeof hostIp !== 'string' || !isIP(hostIp) || !hostname) {
      throw Object.assign(new Error('FUNCTIONS_BUILD_UPLOAD_HOST_IP must be an IPv4 or IPv6 address and FUNCTIONS_BUILD_UPLOAD_URL_BASE a valid URL'), { code: 'BUILD_CONFIG_INVALID' });
    }
    config.uploadHostAlias = { ip: hostIp, hostnames: [hostname] };
  }
  return config;
}

export const uploadPath = buildId => `/v1/internal/function-builds/${buildId}/result`;

export function buildJobSpec(build, config) {
  const name = jobNameFor(build.build_id);
  const labels = { 'app.kubernetes.io/managed-by': 'falcone-control-plane', 'app.kubernetes.io/component': 'function-build', [LABEL]: build.build_id };
  const podSecurityContext = { runAsNonRoot: true, runAsUser: NON_ROOT_USER, runAsGroup: NON_ROOT_USER, fsGroup: NON_ROOT_USER, seccompProfile: { type: 'RuntimeDefault' } };
  // The builder refuses symbolic links, which is what a ConfigMap mounted as a folder shows: each input
  // gets its own subPath mount, so it is a regular file.
  const inputs = [languageForBuild(build.language).sourceFile, 'request.json'];
  const common = { image: config.image, imagePullPolicy: 'IfNotPresent', securityContext: structuredClone(containerSecurity) };
  return {
    apiVersion: 'batch/v1', kind: 'Job',
    metadata: { name, namespace: config.namespace, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: BUILD_DEADLINE_SECONDS,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          ...(config.uploadHostAlias ? { hostAliases: [structuredClone(config.uploadHostAlias)] } : {}),
          securityContext: podSecurityContext,
          initContainers: [{
            ...common, name: 'build',
            args: ['build', '--language', build.language, '--in', '/in', '--out', '/out'],
            resources: structuredClone(buildResources),
            volumeMounts: [...inputs.map(file => ({ name: 'source', mountPath: `/in/${file}`, subPath: file, readOnly: true })), { name: 'out', mountPath: '/out' }, { name: 'work', mountPath: '/work' }, { name: 'tmp', mountPath: '/tmp' }],
          }],
          containers: [{
            ...common, name: 'upload',
            args: ['upload', '--out', '/out', '--url', `${config.uploadBase}${uploadPath(build.build_id)}`,
              '--token-file', '/upload/token', '--ca-file', '/upload/ca.crt'],
            resources: structuredClone(uploadResources),
            volumeMounts: [{ name: 'out', mountPath: '/out', readOnly: true }, { name: 'token', mountPath: '/upload/token', subPath: 'token', readOnly: true },
              { name: 'ca', mountPath: '/upload/ca.crt', subPath: 'ca.crt', readOnly: true }, { name: 'upload-tmp', mountPath: '/tmp' }],
          }],
          volumes: [
            { name: 'source', configMap: { name, items: inputs.map(file => ({ key: file, path: file })) } },
            { name: 'ca', configMap: { name, items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
            { name: 'token', secret: { secretName: name, defaultMode: 0o400, items: [{ key: 'token', path: 'token' }] } },
            { name: 'out', emptyDir: { sizeLimit: '64Mi' } },
            { name: 'work', emptyDir: { sizeLimit: '2Gi' } },
            { name: 'tmp', emptyDir: { sizeLimit: '768Mi' } },
            { name: 'upload-tmp', emptyDir: { sizeLimit: '64Mi' } },
          ],
        },
      },
    },
  };
}

function owned(job, kind, name, namespace, data) {
  return {
    apiVersion: 'v1', kind,
    metadata: { name, namespace, labels: job.metadata.labels,
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: job.metadata.name, uid: job.metadata.uid, controller: false, blockOwnerDeletion: true }] },
    ...data,
  };
}

// Creates the Job first so the ConfigMap and the Secret can name it as owner: deleting the Job (or its
// TTL) removes both, and no copy of the source or of the token outlives the build.
export async function createBuildJob(request, build, source, token, config) {
  const spec = buildJobSpec(build, config);
  const name = spec.metadata.name;
  const base = `/apis/batch/v1/namespaces/${enc(config.namespace)}/jobs`;
  let created;
  try { created = (await request('POST', base, spec)).body; }
  catch (error) {
    if (error?.code === 'KUBE_HTTP_403' && (error.quotaExceeded || /exceeded quota/i.test(error.message ?? ''))) error.jobQuotaRejected = true;
    throw error;
  }
  const job = { ...spec, metadata: { ...spec.metadata, uid: created?.metadata?.uid } };
  try {
    const requestJson = JSON.stringify({
      version: 1, language: build.language, entrypoint: build.entrypoint, sourceDigest: build.source_digest,
      ...(build.timeout_ms != null && build.memory_mb != null
        ? { limits: { timeoutMs: build.timeout_ms, memoryMb: build.memory_mb } } : {}),
      ...(build.environment && Object.keys(build.environment).length ? { environment: build.environment } : {}),
    });
    await request('POST', `/api/v1/namespaces/${enc(config.namespace)}/configmaps`,
      owned(job, 'ConfigMap', name, config.namespace, { data: { [languageForBuild(build.language).sourceFile]: source, 'request.json': requestJson, 'ca.crt': config.caPem ?? '' } }));
    await request('POST', `/api/v1/namespaces/${enc(config.namespace)}/secrets`,
      owned(job, 'Secret', name, config.namespace, { type: 'Opaque', stringData: { token } }));
  } catch (error) {
    await deleteBuildJob(request, build, config).catch(() => {});
    throw error;
  }
  return name;
}

export async function getBuildJob(request, build, config) {
  return (await request('GET', `/apis/batch/v1/namespaces/${enc(config.namespace)}/jobs/${enc(jobNameFor(build.build_id))}`)).body;
}

export async function deleteBuildJob(request, build, config) {
  const name = jobNameFor(build.build_id);
  await request('DELETE', `/apis/batch/v1/namespaces/${enc(config.namespace)}/jobs/${enc(name)}`,
    { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Foreground' });
  // Owner references remove these with the Job even if explicit deletion is forbidden.
  // Capacity is released only after the runner confirms that the Job is gone.
  await request('DELETE', `/api/v1/namespaces/${enc(config.namespace)}/secrets/${enc(name)}`).catch(() => {});
  await request('DELETE', `/api/v1/namespaces/${enc(config.namespace)}/configmaps/${enc(name)}`).catch(() => {});
}

export function jobOutcome(job) {
  if (!job) return 'missing';
  const conditions = job.status?.conditions ?? [];
  if (conditions.some(c => c.type === 'Failed' && c.status === 'True') || Number(job.status?.failed ?? 0) > 0) return 'failed';
  if (conditions.some(c => c.type === 'Complete' && c.status === 'True') || Number(job.status?.succeeded ?? 0) > 0) return 'complete';
  return 'running';
}
