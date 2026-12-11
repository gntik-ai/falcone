import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const DOC = new URL('../../docs/contracts/execution-updates.md', import.meta.url);
const canonical = readFileSync(DOC, 'utf8');

const TYPES = ['started', 'heartbeat', 'progress', 'checkpoint_committed', 'cancel_acknowledged', 'cancel_uncertain', 'drain'];
const FIELDS = ['job_id', 'invocation_key', 'attempt_id', 'fencing_token'];

function rows(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^\| ([A-Z]+(?:-[A-Z]+)+) \| (.*) \|$/.exec(line);
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

export function check(text) {
  const errors = [];
  if (!/\| Contract ID \| ctr-execution-updates \|/.test(text)) errors.push('header: contract-id ctr-execution-updates missing');
  if (!/\| Version \| 1 \|/.test(text)) errors.push('header: version 1 missing');
  const r = rows(text);
  const need = (id, tokens) => {
    const row = r.get(id);
    if (row === undefined) return errors.push(`missing rule row ${id}`);
    for (const t of tokens) if (!row.includes(t)) errors.push(`${id}: missing token ${t}`);
  };
  need('EU-TYPES', TYPES);
  need('EU-FIELDS', FIELDS);
  need('EU-TRANSPORT', ['HTTP', 'in-cluster', 'Unauthenticated updates are rejected']);
  need('EU-STALE', ['stale_attempt', 'no state change']);
  need('EU-TERMINAL', ['attempt_terminal', 'no state change']);
  need('EU-LOST', ['heartbeat budget']);
  return errors;
}

test('canonical document passes', () => {
  assert.deepEqual(check(canonical), []);
});

test('negative fixtures are rejected', () => {
  for (const id of ['EU-TYPES', 'EU-FIELDS', 'EU-TRANSPORT', 'EU-STALE', 'EU-TERMINAL', 'EU-LOST']) {
    const mutated = canonical.split('\n').filter((l) => !l.startsWith(`| ${id} |`)).join('\n');
    assert.ok(check(mutated).some((e) => e.includes(id)), `row ${id} removal not rejected`);
  }
  const noFence = check(canonical.replace('fencing_token.', '.'));
  assert.ok(noFence.some((e) => e.includes('fencing_token')));
  for (const t of TYPES) {
    const mutated = canonical.replace(/\| EU-TYPES \|.*\n/, (l) => l.replace(new RegExp(`\\b${t}\\b`), 'x'));
    assert.ok(check(mutated).length > 0, `type ${t} removal not rejected`);
  }
});
