import test from 'node:test';
import assert from 'node:assert/strict';
import { createBuildRunner } from '../../apps/control-plane/function-builds/runner.mjs';
import { sourceDigestOf } from '../../apps/control-plane/function-builds/store.mjs';

test('a fourth source build within ten minutes stays queued when finished Jobs exhaust the quota', async () => {
  const now = new Date('2026-12-26T00:40:00Z');
  const source = 'def main(args):\n    return args\n';
  // The preceding three sequential builds succeeded, but their Jobs have not reached the 600s TTL.
  const completedJobs = Array.from({ length: 3 }, (_, index) => ({
    metadata: { name: `finished-build-${index}` },
    spec: { ttlSecondsAfterFinished: 600 },
    status: { succeeded: 1, completionTime: new Date(now.getTime() - (3 - index) * 60_000).toISOString() },
  }));
  const build = {
    build_id: 'bld_0123456789abcdef01234567', tenant_id: 'tenant', workspace_id: 'workspace',
    function_id: 'function', language: 'python', entrypoint: 'main', source_digest: sourceDigestOf(source),
    status: 'queued', cleanup_pending: false, created_at: now,
  };
  const unexpectedQueries = [];
  // Only database I/O is replaced: claiming, Job creation and error handling run in the real runner/store.
  const query = async (sql, args = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.startsWith('SELECT pg_advisory_')) return { rows: [] };
    if (text.startsWith('SELECT * FROM function_builds WHERE status IN')) {
      return { rows: ['queued', 'building'].includes(build.status) ? [{ ...build }] : [] };
    }
    if (text.startsWith('SELECT * FROM function_builds WHERE cleanup_pending')) return { rows: build.cleanup_pending ? [{ ...build }] : [] };
    if (text.startsWith('SELECT tenant_id, workspace_id FROM function_builds')) {
      return { rows: build.status === 'building' || build.cleanup_pending ? [{ ...build }] : [] };
    }
    if (text.startsWith("SELECT * FROM function_builds WHERE status='queued'")) return { rows: build.status === 'queued' ? [{ ...build }] : [] };
    if (text.startsWith("UPDATE function_builds SET status='building'")) {
      Object.assign(build, { status: 'building', started_at: args[1], job_name: args[2], upload_token_hash: args[3], upload_token_expires_at: args[4] });
      return { rows: [{ ...build }] };
    }
    if (text.startsWith('SELECT source_code FROM fn_actions')) return { rows: [{ source_code: source }] };
    if (text.startsWith('SELECT status, cleanup_pending FROM function_builds')) return { rows: [{ ...build }] };
    if (text.startsWith("UPDATE function_builds SET status='queued'")) {
      Object.assign(build, { status: 'queued', started_at: null, job_name: null, upload_token_hash: null, upload_token_expires_at: null, upload_token_used_at: null });
      return { rows: [] };
    }
    if (text.startsWith("UPDATE function_builds SET status='failed'")) {
      Object.assign(build, { status: 'failed', code: args[1], message: args[2], cleanup_pending: build.status === 'building' });
      return { rows: [{ ...build }] };
    }
    unexpectedQueries.push(text);
    throw new Error(`Unexpected database query: ${text}`);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  let quotaRefusals = 0;
  const request = async (method, path, body) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/apis/batch/v1/namespaces/fn-builds/jobs');
    assert.equal(body.kind, 'Job');
    assert.equal(completedJobs.length, 3);
    quotaRefusals += 1;
    throw Object.assign(new Error('jobs.batch is forbidden: exceeded quota: function-builds, requested: count/jobs.batch=1, used: count/jobs.batch=3, limited: count/jobs.batch=3'), {
      code: 'KUBE_HTTP_403',
    });
  };
  const runner = createBuildRunner({
    pool, request, clock: () => now,
    env: {
      FUNCTIONS_BUILD_NAMESPACE: 'fn-builds',
      FUNCTIONS_BUILDER_IMAGE: `registry.example/builder@sha256:${'a'.repeat(64)}`,
      FUNCTIONS_BUILD_UPLOAD_URL_BASE: 'https://upload.example.invalid',
    },
  });

  await runner.tick();

  assert.deepEqual(unexpectedQueries, [], 'the fixture must support every database query the runner executed');
  assert.equal(quotaRefusals, 1, 'the fourth build must reach Kubernetes and receive the quota refusal');
  assert.equal(build.status, 'queued',
    `An exceeded-quota 403 must leave the build queued for a later tick, instead of failing immediately with ${build.code}: ${build.message}`);
});
