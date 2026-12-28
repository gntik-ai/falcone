import test from 'node:test';
import assert from 'node:assert/strict';

import { validateFlowDefinition } from '../../packages/internal-contracts/src/flow-definition-validator.mjs';

test('FLW-E005 rejects the ask reference in save task input before publication', () => {
  function definition(stepId) {
    return {
      apiVersion: 'v1.0',
      name: 'summarise-and-save',
      inputs: { text: { type: 'string', required: true } },
      nodes: [
        {
          id: stepId,
          type: 'task',
          taskType: 'llm.complete',
          input: { prompt: 'Summarise: ${input.text}' },
          next: 'save'
        },
        {
          id: 'save',
          type: 'task',
          taskType: 'db.query',
          input: {
            operation: 'insert',
            values: { name: '${nodes.' + stepId + '.output.content}' }
          }
        }
      ]
    };
  }

  const renamed = validateFlowDefinition(definition('summary'), { nativeFlow: true });
  assert.equal(renamed.ok, true, JSON.stringify(renamed.errors));

  const result = validateFlowDefinition(definition('ask'), { nativeFlow: true });
  const diagnostic = result.errors.find((error) => error.code === 'FLW-E005' && error.nodeId === 'save');
  assert.ok(
    diagnostic,
    `Expected FLW-E005 on save for task input expression "nodes.ask.output.content"; received ${JSON.stringify(result)}`
  );
  assert.equal(result.ok, false);
  assert.equal(diagnostic.params.expression, 'nodes.ask.output.content');
  assert.match(diagnostic.message, /nodes\.ask\.output\.content/);
  assert.match(diagnostic.message, /\bask\b/);
  assert.match(diagnostic.message, /rename the step/i);
});
