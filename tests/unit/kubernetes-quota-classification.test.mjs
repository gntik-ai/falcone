import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { createKubernetesApi } from '../../apps/control-plane/kubernetes-api.mjs';

for (const [message, quotaExceeded] of [
  ['jobs.batch is forbidden: exceeded quota: function-builds', true],
  ['jobs.batch is forbidden: service account cannot create jobs', false],
]) {
  test(`Kubernetes 403 classification: ${message}`, async t => {
    t.mock.method(https, 'request', (_options, callback) => {
      const req = new EventEmitter();
      req.write = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 403;
        callback(res);
        res.emit('data', JSON.stringify({ kind: 'Status', status: 'Failure', message, code: 403 }));
        res.emit('end');
      };
      return req;
    });
    const api = await createKubernetesApi({
      KUBERNETES_SERVICE_HOST: 'cluster.invalid',
      KUBERNETES_SERVICEACCOUNT_TOKEN_FILE: '/dev/null',
      KUBERNETES_SERVICEACCOUNT_CA_FILE: '/dev/null',
      KUBERNETES_NAMESPACE_FILE: '/dev/null',
    });
    await assert.rejects(api.request('POST', '/apis/batch/v1/namespaces/builds/jobs', {}), error => {
      assert.equal(error.code, 'KUBE_HTTP_403');
      assert.equal(error.message, 'Kubernetes lifecycle operation failed');
      assert.equal(error.quotaExceeded, quotaExceeded);
      return true;
    });
  });
}
