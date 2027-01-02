import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from '../support/workflow-backend.mjs';
import { validateFlowDefinitionSchema } from '../../packages/internal-contracts/src/flow-definition-schema-validator.mjs';
import { validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';

// Issue #2322: the previous engine has no time limit rule, and some step names break expressions.
const approval = extra => ({ apiVersion: 'v1.0', name: 'gate', nodes: [{ id: 'review', type: 'approval', timeout: 'PT1H', ...extra }] });

for (const onTimeout of ['fail', 'reject']) test(`a run on the previous engine refuses onTimeout ${onTimeout} instead of ignoring it`, async t => {
  const started = [];
  const temporalClient = { workflow: { start: async (...args) => { started.push(args); return {}; } } };
  const h = await harness(t, { nativeAlpha: false, temporalClient });
  await h.store.insertVersion({ tenantId: 'tenant-a', workspaceId: 'workspace-a', flowId: 'order', definition: approval({ onTimeout }) });
  const refused = await h.request('POST');
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'APPROVAL_ON_TIMEOUT_UNSUPPORTED');
  assert.match(refused.body.message, /"review" sets onTimeout/);
  assert.equal(started.length, 0);
});

test('the schema accepts only fail and reject for onTimeout', () => {
  for (const onTimeout of ['fail', 'reject']) assert.equal(validateFlowDefinitionSchema(approval({ onTimeout })).ok, true);
  assert.equal(validateFlowDefinitionSchema(approval({ onTimeout: 'approve' })).ok, false);
});

const branch = (stepId, when) => ({ apiVersion: 'v1.0', name: 'gate', nodes: [
  { id: stepId, type: 'approval', next: 'route' },
  { id: 'route', type: 'branch', arms: [{ when, next: 'done' }], default: 'done' },
  { id: 'done', type: 'wait', duration: 'PT1S' },
] });
const expressionError = (stepId, when) => validateFlowDefinition(branch(stepId, when)).errors.find(error => error.code === 'FLW-E005');

for (const stepId of ['as', 'true', 'false', 'null', 'for', 'in']) test(`a failing expression that names the step "${stepId}" says to rename it`, () => {
  for (const when of [`nodes.${stepId}.output.approved`, `${stepId}.approved == true`]) {
    const error = expressionError(stepId, when);
    assert.equal(error.params.stepName, stepId, when);
    assert.match(error.message, new RegExp(`step name "${stepId}" cannot be used in expressions; rename the step`));
  }
});

test('other expression failures do not blame a step name', () => {
  assert.equal(expressionError('review', 'nodes.review.output.approved &&').params.stepName, undefined);
  assert.equal(expressionError('as', 'x == "nodes.as" &&').params.stepName, undefined);
  assert.equal(expressionError('as', 'nodes.asset.output &&').params.stepName, undefined);
  assert.equal(expressionError('as', 'nodes["as"].output.approved'), undefined);
});

test('a half-typed node list is validated without throwing', () => {
  assert.doesNotThrow(() => validateFlowDefinition({ apiVersion: 'v1.0', name: 'gate', nodes: [null] }));
});

for (const stepId of ['ask', 'asset', 'trueValue', 'falseStart', 'nullable', 'format', 'index']) {
  test(`keyword-prefixed step "${stepId}" is usable in expressions`, () => {
    for (const when of [`nodes.${stepId}.output.approved`, `${stepId}.approved == true`]) {
      assert.equal(expressionError(stepId, when), undefined, when);
    }
  });
}
