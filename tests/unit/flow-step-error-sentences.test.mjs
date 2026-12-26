// Issue #2327: every code a native step can report has a sentence on the run page, in both languages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const sentences = lang => JSON.parse(read(`apps/web-console-next/src/locales/${lang}/pages.console-flow-run-page.json`)).stepError;

// Codes raised by steps the native worker does not run, by its start-up, or by Temporal-only paths.
const NOT_A_NATIVE_STEP = new Set(['ENGINE_UNAVAILABLE', 'NATIVE_CONFIG_INVALID', 'NATIVE_WORKER_KEY_INVALID',
  'EXECUTION_TOKEN_STORE_UNAVAILABLE', 'EXECUTION_TOKEN_ANCESTRY_UNAVAILABLE', 'EXECUTION_TOKEN_BINDING_PENDING',
  'LLM_BATCH_NOT_TERMINAL', 'LLM_BATCH_RUN_TOO_LATE']);

test('the codes written in the worker and its internal routes are all in the table', () => {
  const activities = 'apps/workflow-worker/src/activities';
  const sources = [...readdirSync(new URL(activities, root)).filter(name => name.endsWith('.mjs')).map(name => `${activities}/${name}`),
    'apps/workflow-worker/src/native-worker-runtime.mjs', 'apps/control-plane/flow-resource-steps.mjs',
    'apps/control-plane/flow-function-invoke.mjs', 'apps/control-plane/flow-run-authority.mjs'];
  const codes = new Set();
  for (const source of sources) {
    for (const match of read(source).matchAll(/(?:toNonRetryable|toRetryable|fail|failureReport|TaskError|refusal|refuse)\((?:[0-9]{3}, )?'([A-Z][A-Z0-9_]+)'/g)) codes.add(match[1]);
  }
  assert.ok(codes.size > 30, 'the scan found the codes');
  for (const lang of ['en', 'es']) {
    const table = sentences(lang);
    assert.deepEqual([...codes].filter(code => !NOT_A_NATIVE_STEP.has(code) && !table[code]), [], lang);
  }
});

// db.query and llm.complete run a control-plane executor in the worker and report its codes as they are, so
// every code written in those sources needs a sentence unless it is listed here with the reason it cannot.
const EXECUTOR_SOURCES = ['postgres-data-executor.mjs', 'errors.mjs', 'connection-registry.mjs', 'workspace-dsn-resolver.mjs',
  'vector-capability.mjs', 'llm-executor.mjs', 'llm-usage-store.mjs', 'provider-auth.mjs', 'provider-credential-broker.mjs',
  'byok-provider-guard.mjs'].map(name => `apps/control-plane-executor/src/runtime/${name}`);
const NOT_REPORTED_BY_A_STEP = new Set([
  // Connection, model and usage administration routes.
  'INVALID_DISPLAY_NAME', 'INVALID_MODEL_SNAPSHOT', 'LLM_DEFAULT_MODEL_NOT_SELECTABLE', 'LLM_CONNECTION_EXISTS',
  'LLM_CONNECTION_LIMIT_REACHED', 'LLM_DEFAULT_REQUIRED', 'INVALID_LLM_USAGE_QUERY',
  'BYOK_WORKSPACE_SECRET_NOT_FOUND', 'BYOK_WORKSPACE_SECRET_UNRESOLVED',
  // LLM batches, schema changes and query-text embedding, none of which a native step does.
  'LLM_BATCH_UNSUPPORTED', 'DDL_TARGET_DB_FORBIDDEN', 'EMBEDDING_PROVIDER_MISSING',
  // db.query reports it as SCHEMA_ERROR.
  'UNDEFINED_COLUMN',
]);

test('the codes the in-worker executors pass on to a step are all in the table', () => {
  const codes = new Set(EXECUTOR_SOURCES.flatMap(source => [...read(source).matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/g)].map(match => match[1])));
  assert.ok(codes.has('INTERNAL_ERROR') && codes.has('BYOK_ENDPOINT_BLOCKED'), 'the scan found the codes');
  for (const lang of ['en', 'es']) {
    const table = sentences(lang);
    assert.deepEqual([...codes].filter(code => !NOT_REPORTED_BY_A_STEP.has(code) && !table[code]), [], lang);
  }
});

// functions.invoke forwards the synchronous invocation refusal codes unchanged.
test('synchronous invocation refusal codes have a sentence in both languages', () => {
  const source = read('apps/control-plane/synchronous-native-invoke.mjs');
  const table = source.split('export function invokeRefusal(')[1].split('const [status, code, message, reason]')[0];
  const codes = [...table.matchAll(/\[\d{3}, '([A-Z][A-Z0-9_]+)'/g)].map(match => match[1]);
  assert.ok(codes.includes('FUNCTION_NOT_BUILT'), 'the scan found the unbuilt Function refusal');
  for (const lang of ['en', 'es']) {
    assert.deepEqual(codes.filter(code => !sentences(lang)[code]), [], lang);
  }
});

test('English and Spanish cover the same codes with one sentence each', () => {
  const en = sentences('en'), es = sentences('es');
  assert.deepEqual(Object.keys(es), Object.keys(en));
  for (const [code, sentence] of [...Object.entries(en), ...Object.entries(es)]) assert.match(sentence, /^\S[^\n]*\.$/, code);
  for (const code of Object.keys(en)) assert.notEqual(en[code], es[code], code);
});
