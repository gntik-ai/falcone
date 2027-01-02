import test from 'node:test';
import assert from 'node:assert/strict';
import { functionAllowanceDateAccepted } from '../../apps/control-plane/function-allowance-date.mjs';
import { FUNCTION_LANGUAGES } from '../../apps/control-plane/function-builds/languages.mjs';
import { deployPythonComponent, fetchPythonComponent } from '../../apps/control-plane/functions-api/revisions/python-component.mjs';
import { listPythonComponents } from '../../apps/control-plane/functions-api/revisions/component-list.mjs';
import { scope, worker, env } from '../support/python-component.mjs';

for (const language of FUNCTION_LANGUAGES) {
  test(`${language.builderLanguage} retains its own imported start boundary`, () => {
    const start = new Date(`${language.allowance.windowStart}T00:00:00Z`);
    assert.equal(functionAllowanceDateAccepted(start, language.allowance), true);
    assert.equal(functionAllowanceDateAccepted(new Date(start.getTime() - 1), language.allowance), false);
    for (const date of [undefined, null, '', '2030-01-01', new Date('invalid')]) {
      assert.equal(functionAllowanceDateAccepted(date, language.allowance), false);
    }
    for (const windowStart of [undefined, null, '', 'invalid', '2026-02-30']) {
      assert.equal(functionAllowanceDateAccepted(start, { windowStart }), false);
    }
  });
  for (const date of ['2026-12-22T23:59:59Z', '2027-01-15', '2027-02-01T00:00:00Z', '2030-01-01']) {
    const changes = [{ FUNCTIONS_INSTALLATION_SCOPE: 'production' }, { FUNCTIONS_INSTALLATION_SCOPE: undefined },
      { FUNCTIONS_INSTALLATION_SCOPE: 'unknown' }, { FUNCTIONS_NATIVE_ALPHA: 'false' }];
    if (date.startsWith('2026')) changes.push({});
    for (const change of changes) test(`${language.builderLanguage} refuses upload, list and fetch on ${date} with ${JSON.stringify(change)}`, async () => {
      const options = { env: { ...env, FUNCTIONS_SOURCE_BUILD: 'beta', ...change }, clock: () => new Date(date),
        expectedLanguage: language.builderLanguage, allowSourceBuild: true };
      const db = { query() { assert.fail('database accessed before admission'); } };
      await assert.rejects(deployPythonComponent(db, scope, {}, options), { code: language.componentPolicy.refusalCode ?? 'PYTHON_ALPHA_REFUSED' });
      await assert.rejects(listPythonComponents(db, worker, options), { code: 'PYTHON_ALPHA_REFUSED' });
      await assert.rejects(fetchPythonComponent(db, worker, scope, 'unused', options), { code: 'PYTHON_ALPHA_REFUSED' });
    });
  }
}
