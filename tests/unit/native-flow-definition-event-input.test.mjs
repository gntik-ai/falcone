import test from 'node:test';
import assert from 'node:assert/strict';
import { translateNativeDefinition } from '../../apps/control-plane-executor/src/runtime/native-flow-definition.mjs';

test('Platform-event flows declare an optional object event input for message starts without author inputs', () => {
  const definition = {
    apiVersion: 'v1.0',
    triggers: [{ kind: 'platform-event', topic: 'beta-events' }],
    nodes: [{
      id: 'invoke',
      type: 'task',
      taskType: 'functions.invoke',
      input: { actionId: 'json-transform', params: { value: 'message received' } },
    }],
  };
  const original = structuredClone(definition);

  const translated = translateNativeDefinition({
    tenantId: 'tenant',
    workspaceId: 'workspace',
    flowId: 'rc1-event-check',
    version: 1,
    definition,
  });

  assert.deepEqual(
    translated.definition.graph.inputs?.event,
    { type: 'object' },
    'Falcone must declare graph.inputs.event as an optional object so the engine accepts message start input',
  );
  assert.deepEqual(definition, original, 'Translation must preserve the stored author definition');
});
