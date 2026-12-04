import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFlowDefinitionSchema } from '../../packages/internal-contracts/src/flow-definition-schema-validator.mjs';

test('flow-definition: a complete map node validates in v1.1 and is rejected in v1.0', () => {
  const definition = {
    apiVersion: 'v1.1',
    name: 'map-flow',
    nodes: [{
      id: 'map-items',
      type: 'map',
      collection: '[1, 2]',
      maxItems: 2,
      maxConcurrency: 1,
      failurePolicy: { mode: 'fail-fast' },
      body: { id: 'process-item', type: 'task', taskType: 'noop' }
    }]
  };

  const result = validateFlowDefinitionSchema(definition);
  assert.equal(result.ok, true, `A complete v1.1 map should validate. Errors: ${result.errors.map(({ message }) => message).join('; ')}`);
  assert.equal(
    validateFlowDefinitionSchema({ ...definition, apiVersion: 'v1.0' }).ok,
    false,
    'The same map should be rejected under v1.0'
  );
});
