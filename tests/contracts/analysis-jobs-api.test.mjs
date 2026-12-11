import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const DOC = new URL('../../docs/contracts/analysis-jobs-api.md', import.meta.url);
const canonical = readFileSync(DOC, 'utf8');

function rows(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^\| ([A-Z]+(?:-[A-Z]+)+) \| (.*) \|$/.exec(line);
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

function fields(text) {
  const sec = text.split('## Submit request fields')[1] ?? '';
  return [...sec.matchAll(/^- (\S+)$/gm)].map((m) => m[1]);
}

function listed(row, universe) {
  return universe.filter((t) => new RegExp(`\\b${t}\\b`).test(row));
}

export function check(text) {
  const errors = [];
  if (!/\| Contract ID \| ctr-analysis-jobs-api \|/.test(text)) errors.push('header: contract-id ctr-analysis-jobs-api missing');
  if (!/\| Version \| 1 \|/.test(text)) errors.push('header: version 1 missing');
  const r = rows(text);
  const need = (id, tokens) => {
    const row = r.get(id);
    if (row === undefined) return errors.push(`missing rule row ${id}`);
    for (const t of tokens) if (!row.includes(t)) errors.push(`${id}: missing token ${t}`);
  };
  need('AJ-SUBMIT-DURABLE', ['job_id', 'durable commit']);
  need('AJ-SCOPE-DERIVED', ['verified identity']);
  need('AJ-SCOPE-AUTHZ', ['status', 'progress', 'cancel', 'not_found']);
  need('AJ-DURATION', ['max_runtime', 'independent of HTTP and WebSocket connection deadlines']);
  need('AJ-RESTART', ['resume_from_checkpoint', 'restart_from_beginning', 'last_checkpoint_ref is null', 'recovery_restarts_computation=true']);
  need('AJ-CANCEL', ['cancel_requested', 'cancel_acknowledged', 'cancel_uncertain']);
  for (const f of fields(text)) {
    if (f === 'tenant_id' || f === 'workspace_id') errors.push(`submit request field list contains forbidden ${f}`);
  }
  if (fields(text).length === 0) errors.push('submit request field list missing');
  const cancel = r.get('AJ-CANCEL');
  if (cancel) {
    const found = listed(cancel, ['cancel_requested', 'cancel_acknowledged', 'cancel_uncertain']);
    const all = cancel.match(/cancel_[a-z]+/g) ?? [];
    if (all.some((x) => !found.includes(x))) errors.push('AJ-CANCEL: unexpected state');
  }
  const restart = r.get('AJ-RESTART');
  if (restart) {
    if (!/last_checkpoint_ref is null, status reports restart_from_beginning and recovery_restarts_computation=true/.test(restart)) errors.push('AJ-RESTART: null last_checkpoint_ref not tied to restart_from_beginning and recovery_restarts_computation=true');
    const all = restart.match(/(?:resume_from_checkpoint|restart_from_[a-z]+)/g) ?? [];
    if (all.some((x) => !['resume_from_checkpoint', 'restart_from_beginning'].includes(x))) errors.push('AJ-RESTART: unexpected policy');
  }
  return errors;
}

test('canonical document passes', () => {
  assert.deepEqual(check(canonical), []);
});

test('negative fixtures are rejected', () => {
  const ids = ['AJ-SUBMIT-DURABLE', 'AJ-SCOPE-DERIVED', 'AJ-SCOPE-AUTHZ', 'AJ-DURATION', 'AJ-RESTART', 'AJ-CANCEL'];
  for (const id of ids) {
    const mutated = canonical.split('\n').filter((l) => !l.startsWith(`| ${id} |`)).join('\n');
    const errs = check(mutated);
    assert.ok(errs.some((e) => e.includes(id)), `row ${id} removal not rejected: ${errs}`);
  }
  for (const f of ['tenant_id', 'workspace_id']) {
    const mutated = canonical.replace('- profile\n', `- profile\n- ${f}\n`);
    const errs = check(mutated);
    assert.ok(errs.some((e) => e.includes(f)), `${f} not rejected`);
  }
  assert.ok(check(canonical.replace('restart_from_beginning and recovery', 'nothing and recovery')).length > 0);
  assert.ok(check(canonical.replace('| Version | 1 |', '| Version | 2 |')).length > 0);
});
