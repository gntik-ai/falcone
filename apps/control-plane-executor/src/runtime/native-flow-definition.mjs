const refuse = node => { throw Object.assign(new Error(`Unsupported node: ${node ?? 'definition'}`), { statusCode: 422, code: 'NATIVE_DEFINITION_REJECTED' }); };
const only = (value, fields) => value && Object.keys(value).every(key => fields.includes(key));
const literal = value => {
  if (typeof value === 'string') return !value.includes('${');
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(literal);
  return value && typeof value === 'object' && Object.values(value).every(literal);
};

// Translate only semantics the alpha interpreter can preserve exactly.
export function translateNativeDefinition({ flowId, version, definition: d }) {
  if (!d || !Array.isArray(d.nodes) || !d.nodes.length) refuse('definition');
  const nodes = new Map();
  for (const node of d.nodes) {
    if (typeof node?.id !== 'string' || !node.id || nodes.has(node.id)) refuse(node?.id);
    nodes.set(node.id, node);
    const fields = node.type === 'sequence' ? ['id', 'type', 'steps', 'name', 'description'] : ['id', 'type', 'taskType', 'input', 'name', 'description'];
    if (!['sequence', 'task'].includes(node.type) || !only(node, fields)) refuse(node.id);
  }
  if (d.apiVersion !== 'v1.0' || !only(d, ['apiVersion', 'name', 'description', 'canvasMetadata', 'nodes'])) refuse(d.nodes[0].id);
  const visited = new Set(), sequence = [];
  function visit(id) {
    const node = nodes.get(id);
    if (!node || visited.has(id)) refuse(id);
    visited.add(id);
    if (node.type === 'sequence') {
      if (!Array.isArray(node.steps) || !node.steps.length) refuse(id);
      node.steps.forEach(visit);
    } else {
      if (node.taskType !== 'functions.invoke' || !only(node.input, ['actionId', 'params']) || typeof node.input.actionId !== 'string' || !node.input.actionId || !literal(node.input.actionId) || !Object.hasOwn(node.input, 'params') || !literal(node.input.params)) refuse(id);
      sequence.push({ id, type: 'functions.invoke', target: node.input.actionId, input: { kind: 'literal', value: node.input.params } });
    }
  }
  visit(d.nodes[0].id);
  for (const node of d.nodes) if (!visited.has(node.id)) refuse(node.id);
  return { flowRef: flowId, definitionVersion: String(version), definition: { apiVersion: 'v1.0', sequence } };
}
