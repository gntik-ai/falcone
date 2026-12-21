import assert from 'node:assert/strict';
import { sha256, componentManifest } from './python-alpha-component.mjs';

// Reuse the staging runtime package's public visibility and repository permissions.
// Component tags are disjoint from every image tag produced by the image workflows.
export const registryRepository = 'gntik-ai/in-falcone-fn-runtime';
const origin = 'https://ghcr.io';

// Credentials remain in memory. All authenticated requests are restricted to GHCR.
export async function publishComponent(bytes, record, { token, actor, request = fetch }) {
  assert.equal(record.artifactId, sha256(bytes), 'Validated component bytes changed');
  assert.equal(record.registry, `ghcr.io/${registryRepository}`, 'Build record names another registry repository');
  assert.equal(record.validation, 'passed');
  assert.ok(record.ci.commit && record.ci.url && record.ci.attempt, 'CI identity required');
  assert.ok(token && actor, 'Workflow GITHUB_TOKEN and actor required');
  const { config, manifest, digest } = componentManifest(bytes, record);
  const exchange = async authenticated => {
    const scope = `repository:${registryRepository}:${authenticated ? 'pull,push' : 'pull'}`;
    const response = await request(`${origin}/token?service=ghcr.io&scope=${encodeURIComponent(scope)}`, {
      headers: authenticated ? { Authorization: `Basic ${Buffer.from(`${actor}:${token}`).toString('base64')}` } : {},
      redirect: 'error',
    });
    assert.ok(response.ok, `GHCR token exchange failed (${response.status}); anonymous access requires a public package`);
    const body = await response.json();
    assert.ok(body.token ?? body.access_token, 'Missing GHCR bearer token');
    return body.token ?? body.access_token;
  };
  const anonymousBearer = await exchange(false);
  const visibility = await request(`${origin}/v2/${registryRepository}/tags/list?n=1`, {
    headers: { Authorization: `Bearer ${anonymousBearer}` }, redirect: 'error',
  });
  assert.ok(visibility.ok, `Public staging package preflight failed (${visibility.status}); refusing to create a private package`);
  const bearer = await exchange(true);
  const api = async (path, method, body, contentType) => {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin, 'Refusing credentials outside GHCR');
    assert.ok(url.pathname.startsWith(`/v2/${registryRepository}/`), 'Refusing another registry repository');
    const response = await request(url, { method, body, redirect: 'error', headers: {
      Authorization: `Bearer ${bearer}`, ...(contentType ? { 'Content-Type': contentType } : {}),
    } });
    assert.ok(response.ok, `GHCR ${method} failed (${response.status})`);
    return response;
  };
  for (const blob of [config, bytes]) {
    const upload = await api(`/v2/${registryRepository}/blobs/uploads/`, 'POST');
    const location = upload.headers.get('location');
    assert.ok(location, 'GHCR upload location missing');
    const url = new URL(location, origin);
    url.searchParams.set('digest', sha256(blob));
    await api(url.href, 'PUT', blob, 'application/octet-stream');
  }
  // The tag distinguishes reruns; consumers use only the immutable manifest digest.
  const tag = `python-json-transform-run-${record.ci.url.split('/').at(-1)}-${record.ci.attempt}`;
  await api(`/v2/${registryRepository}/manifests/${tag}`, 'PUT', manifest, 'application/vnd.oci.image.manifest.v1+json');
  const pull = async path => {
    const response = await request(`${origin}/v2/${registryRepository}/${path}`, {
      headers: { Authorization: `Bearer ${anonymousBearer}`, Accept: 'application/vnd.oci.image.manifest.v1+json' },
      // GHCR blob downloads can redirect to a public storage URL. Fetch strips
      // Authorization when following a cross-origin redirect.
      redirect: 'follow',
    });
    assert.ok(response.ok, `Anonymous GHCR pull failed (${response.status}); package must be public`);
    return Buffer.from(await response.arrayBuffer());
  };
  assert.equal(sha256(await pull(`manifests/${digest}`)), digest, 'Pulled manifest digest differs');
  assert.equal(sha256(await pull(`blobs/${record.artifactId}`)), record.artifactId, 'Pulled component digest differs');
  assert.equal(sha256(await pull(`blobs/${sha256(config)}`)), sha256(config), 'Pulled build record differs');
  return { ...record, status: 'published-and-verified', ociDigest: digest, reference: `${origin.slice(8)}/${registryRepository}@${digest}`,
    anonymousPull: 'passed' };
}
