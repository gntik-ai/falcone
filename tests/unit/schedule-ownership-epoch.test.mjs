import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { FIELDS, STATES, ERRORS, TRANSITIONS, transition, admit } from '../../apps/control-plane-executor/src/runtime/schedule-ownership-epoch.mjs';

// Independent literals: changes to the implementation must not redefine the contract.
const fields = ['tenantId', 'workspaceId', 'scheduleId', 'owningBackend', 'targetBackend', 'epoch', 'handoverState', 'handoverBoundary', 'actor', 'reason'];
const states = ['active', 'admission_paused', 'fenced', 'reconciling', 'enabled'];
const errors = ['STALE_EPOCH', 'FORBIDDEN_TRANSITION', 'CONCURRENT_HANDOVER', 'STALE_OWNER', 'ADMISSION_PAUSED'];
const transitions = [
  { from: 'active', to: 'admission_paused', step: 'pause' },
  { from: 'enabled', to: 'admission_paused', step: 'pause' },
  { from: 'admission_paused', to: 'fenced', step: 'fence' },
  { from: 'fenced', to: 'reconciling', step: 'reconcile' },
  { from: 'reconciling', to: 'enabled', step: 'enable' },
];
const initial = () => ({ tenantId: 'tenant', workspaceId: 'workspace', scheduleId: 'schedule', owningBackend: 'legacy', targetBackend: null, epoch: 4, handoverState: 'active', handoverBoundary: 'boundary', actor: 'operator', reason: 'migration' });
const denied = (error) => ({ ok: false, error });

describe('schedule-ownership-epoch:transitions', () => {
  it('exports exactly the frozen contract', () => {
    for (const [actual, expected] of [[FIELDS, fields], [STATES, states], [ERRORS, errors], [TRANSITIONS, transitions]]) {
      assert.deepEqual(actual, expected);
      assert.ok(Object.isFrozen(actual));
    }
    TRANSITIONS.forEach((edge) => assert.ok(Object.isFrozen(edge)));
  });

  for (const from of states) for (const to of states) {
    it(`${from} -> ${to} obeys the transition contract without mutation`, () => {
      const record = Object.freeze({ ...initial(), handoverState: from, targetBackend: 'native' });
      const before = { ...record };
      const result = transition(record, record.epoch, { handoverState: to, targetBackend: 'native' });
      const edge = transitions.find((item) => item.from === from && item.to === to);
      if (to === 'admission_paused' && ['admission_paused', 'fenced', 'reconciling'].includes(from)) {
        assert.deepEqual(result, denied('CONCURRENT_HANDOVER'));
      } else if (!edge) {
        assert.deepEqual(result, denied('FORBIDDEN_TRANSITION'));
      } else {
        assert.deepEqual(result, { ok: true, record: { ...before, handoverState: to, epoch: before.epoch + (edge.step === 'pause' ? 1 : 0), owningBackend: edge.step === 'enable' ? 'native' : 'legacy' } });
      }
      assert.deepEqual(record, before);
      assert.deepEqual(transition(record, record.epoch - 1, { handoverState: to, targetBackend: 'native' }), denied('STALE_EPOCH'));
      assert.deepEqual(record, before);
    });
  }

  it('hands over and rolls back through the same steps without moving runs', () => {
    let record = Object.freeze(initial());
    assert.deepEqual(admit(record, 'legacy', 4), { ok: true });
    for (const backend of ['native', 'legacy']) {
      const previousEpoch = record.epoch;
      const oldOwner = record.owningBackend;
      for (const state of ['admission_paused', 'fenced', 'reconciling', 'enabled']) {
        const before = structuredClone(record);
        const result = transition(record, record.epoch, { handoverState: state, targetBackend: backend });
        assert.equal(result.ok, true);
        assert.deepEqual(record, before);
        record = Object.freeze(result.record);
        assert.equal(record.epoch, previousEpoch + 1);
        assert.deepEqual(Object.keys(record).sort(), [...fields].sort());
        if (state !== 'enabled') {
          assert.equal(record.owningBackend, oldOwner);
          assert.deepEqual(admit(record, oldOwner, record.epoch), denied('ADMISSION_PAUSED'));
        }
      }
      assert.equal(record.owningBackend, backend);
      assert.deepEqual(admit(record, oldOwner, record.epoch), denied('STALE_OWNER'));
      assert.deepEqual(admit(record, backend, previousEpoch), denied('STALE_EPOCH'));
      assert.deepEqual(admit(record, backend, record.epoch), { ok: true });
    }
  });

  it('requires a target backend on pause', () => {
    const record = Object.freeze(initial());
    assert.deepEqual(transition(record, 4, { handoverState: 'admission_paused' }), denied('FORBIDDEN_TRANSITION'));
    assert.deepEqual(record, initial());
  });
});

describe('schedule-ownership-epoch:contract-doc', () => {
  it('documents exactly the field, state, error and transition tables', async () => {
    const doc = await readFile(new URL('../../docs/reference/architecture/flow-schedule-management.md', import.meta.url), 'utf8');
    function table(title, header) {
      const section = doc.split(`### ${title}\n`);
      assert.equal(section.length, 2, `one ${title} section`);
      const lines = section[1].split('\n### ')[0].split('\n').filter((line) => line.startsWith('|'));
      const rows = lines.map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
      assert.deepEqual(rows[0], header);
      assert.equal(rows[1].length, header.length);
      assert.ok(rows[1].every((cell) => /^-+$/.test(cell)));
      rows.slice(2).forEach((row) => assert.equal(row.length, header.length));
      return rows.slice(2);
    }
    assert.deepEqual(table('Contract fields', ['Field', 'Meaning']).map(([name]) => name), fields);
    assert.deepEqual(table('Contract states', ['State', 'Meaning']).map(([name]) => name), states);
    assert.deepEqual(table('Contract errors', ['Error', 'Meaning']).map(([name]) => name), errors);
    assert.deepEqual(table('Contract transitions', ['From', 'To', 'Step']).map(([from, to, step]) => ({ from, to, step })), transitions);
  });
});
