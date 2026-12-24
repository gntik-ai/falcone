export const largeTaskRunInputSchema = Object.freeze({
  $id: 'flows/activity/largeTask.run/input', type: 'object', required: ['profile'],
  properties: { profile: { type: 'string', minLength: 1 }, parameters: { 'x-falcone-expression': true } }, additionalProperties: false,
});
export const largeTaskRunOutputSchema = Object.freeze({
  $id: 'flows/activity/largeTask.run/output', type: 'object', required: ['code', 'result', 'logTail'],
  properties: { code: { const: 'LARGE_TASK_SUCCEEDED' }, result: {}, logTail: { type: 'string' } }, additionalProperties: false,
});
