import { parse } from 'cel-js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const { CELLexer } = await import(new URL('./tokens.js', pathToFileURL(createRequire(import.meta.url).resolve('cel-js'))).href);
// Offline executable contract oracle. No transport, persistence or authentication.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
export const contractVersion = 'ctr-engine-definition-api/v1';
export const schema = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url)));
const ajv = new Ajv({ strict: false });
ajv.addSchema(schema);
export const valid = (name, value) => ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);
export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Non-JSON value');
    return encoded;
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
export const digest = value => 'sha256:' + createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const refusal = reason => ({ reason });
export function compile(scope, request) {
  if (!valid('Scope', scope)) return refusal('identity_required');
  if (request?.definition?.apiVersion !== undefined && request.definition.apiVersion !== 'v1.0') return refusal('unsupported_version');
  if (Array.isArray(request?.definition?.sequence) && request.definition.sequence.some(n => n?.type !== 'functions.invoke')) return refusal('unsupported_node');
  if (request?.definition && Object.hasOwn(request.definition, 'graph')) {
    const header = { ...request, definition: { ...request.definition, graph: { nodes: [{ id: 'oracle', type: 'task', taskType: 'functions.invoke' }] } } };
    if (!valid('PublishRequest', header) || Buffer.byteLength(canonical(request.definition)) > 1024 * 1024) return refusal('invalid_request');
    const node = invalidGraph(request.definition.graph);
    if (node !== undefined) return { reason: 'unsupported_node', node };
    const plan = { interpreterVersion: 'beta-graph-v1', graph: request.definition.graph };
    const identity = { contractVersion, tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: request.flowRef, definitionVersion: request.definitionVersion };
    return { ...request, definitionHash: digest({ ...identity, definition: request.definition }), compiledPlanHash: digest({ ...identity, plan }), plan };
  }
  if (!valid('PublishRequest', request)) return refusal('invalid_request');
  const tasks = request.definition.sequence;
  if (new Set(tasks.map(n => n.id)).size !== tasks.length || tasks[0].input.kind === 'previous_output') return refusal('invalid_sequence');
  const plan = { interpreterVersion: 'alpha-sequence-v1', nodes: tasks.map((n, i) => ({ operationId: n.id, dependencies: i ? [tasks[i - 1].id] : [], type: n.type, target: n.target, input: n.input })) };
  const identity = { contractVersion, tenantId: scope.tenantId, workspaceId: scope.workspaceId, flowRef: request.flowRef, definitionVersion: request.definitionVersion };
  return { ...request, definitionHash: digest({ ...identity, definition: request.definition }), compiledPlanHash: digest({ ...identity, plan }), plan };
}
// A record is oracle input, never a body supplied by a caller.
function verifyRecord(record) {
  if (!valid('Scope', record.scope) || !valid('Publication', record.publication)) throw new Error('Invalid stored publication');
  const p = record.publication;
  const recomputed = compile(record.scope, { flowRef: p.flowRef, definitionVersion: p.definitionVersion, definition: p.definition });
  if (canonical(recomputed) !== canonical(p)) throw new Error('Corrupt stored publication');
  return p;
}
const sameScope = (a, b) => a.tenantId === b.tenantId && a.workspaceId === b.workspaceId;
export function publicationOutcome(scope, request, record) {
  const next = compile(scope, request);
  if ('reason' in next) return { status: next.reason === 'identity_required' ? 401 : next.reason === 'invalid_request' ? 400 : 422, body: next };
  const prior = record && sameScope(scope, record.scope) && record.publication.flowRef === request.flowRef && record.publication.definitionVersion === request.definitionVersion ? verifyRecord(record) : undefined;
  if (prior && canonical(prior) !== canonical(next)) return { status: 409, body: refusal('immutable_version_conflict') };
  return { status: prior ? 200 : 201, body: next };
}
export function getOutcome(scope, request, record) {
  if (!valid('Scope', scope)) return { status: 401, body: refusal('identity_required') };
  if (!valid('GetRequest', request)) return { status: 400, body: refusal('invalid_request') };
  if (record && sameScope(scope, record.scope) && record.publication.flowRef === request.flowRef && record.publication.compiledPlanHash === request.compiledPlanHash) return { status: 200, body: verifyRecord(record) };
  return { status: 404, body: refusal('not_found') };
}

// Independent publication oracle for the additive beta graph contract.
function invalidGraph(graph) {
  const nodes = graph?.nodes;
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 200) return 'graph';
  const ids = new Set();
  const expression = source => {
    if (!source.length || source.length > 4096 || CELLexer.tokenize(source).errors.length || !parse(source).isSuccess) throw Error();
  };
  function templates(value) {
    if (Array.isArray(value)) { value.forEach(templates); return; }
    if (value && typeof value === 'object') { Object.values(value).forEach(templates); return; }
    if (typeof value !== 'string') return;
    for (let i = 0; i < value.length; i++) {
      if (value.startsWith('$${',i) || value.startsWith('\\${',i)) { i += 2; continue; }
      if (!value.startsWith('${',i)) continue;
      const begin = i + 2; let depth = 1, quote = ''; i = begin;
      for (; i < value.length; i++) {
        const ch = value[i];
        if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) break;
      }
      if (depth) throw Error();
      expression(value.slice(begin,i));
    }
  }
  for (const n of nodes) {
    if (!valid('GraphNode', n) || ids.has(n.id)) return String(n?.id ?? 'graph');
    ids.add(n.id);
    try {
      if (n.type === 'task') templates(n.input);
      if (n.type === 'branch') for (const a of n.arms) expression(a.when.startsWith('${') ? a.when.slice(2,-1) : a.when);
    } catch { return n.id; }
  }
  if (!valid('Graph', graph)) return 'graph';
  for (const [name, field] of Object.entries(graph.inputs ?? {})) {
    if (Object.hasOwn(field, 'default') && !ajv.validate({ type: field.type }, field.default)) return name;
  }
  const byId = new Map(nodes.map(n => [n.id,n])); const active = new Set(), reached = new Set(), cache = new Map();
  const walk = (id, owner) => {
    if (!byId.has(id)) throw owner;
    if (active.has(id)) throw id;
    if (cache.has(id)) return cache.get(id);
    active.add(id); reached.add(id); const n = byId.get(id), result = new Set([id]);
    const add = (child, parallel) => { for (const key of walk(child,id)) { if (parallel && result.has(key)) throw key; result.add(key); } };
    if (n.type === 'sequence') n.steps.forEach(c => add(c,false));
    if (n.type === 'parallel') n.branches.forEach(c => add(c,true));
    if (n.type === 'branch') [...n.arms.map(a=>a.next), ...(n.default ? [n.default] : [])].forEach(c => add(c,false));
    if (n.next) add(n.next,false);
    active.delete(id); cache.set(id,result); return result;
  };
  try { walk(nodes[0].id,nodes[0].id); } catch (id) { return id; }
  return nodes.find(n => !reached.has(n.id))?.id;
}
