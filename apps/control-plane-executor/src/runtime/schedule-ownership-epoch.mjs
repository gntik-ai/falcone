/** Pure schedule portion of ctr-admission-ownership-epoch; no engine operations. */
export const FIELDS = Object.freeze([
  'tenantId', 'workspaceId', 'scheduleId', 'owningBackend', 'targetBackend',
  'epoch', 'handoverState', 'handoverBoundary', 'actor', 'reason',
]);
export const STATES = Object.freeze([
  'active', 'admission_paused', 'fenced', 'reconciling', 'enabled',
]);
export const ERRORS = Object.freeze([
  'STALE_EPOCH', 'FORBIDDEN_TRANSITION', 'CONCURRENT_HANDOVER', 'STALE_OWNER', 'ADMISSION_PAUSED',
]);
export const TRANSITIONS = Object.freeze([
  Object.freeze({ from: 'active', to: 'admission_paused', step: 'pause' }),
  Object.freeze({ from: 'enabled', to: 'admission_paused', step: 'pause' }),
  Object.freeze({ from: 'admission_paused', to: 'fenced', step: 'fence' }),
  Object.freeze({ from: 'fenced', to: 'reconciling', step: 'reconcile' }),
  Object.freeze({ from: 'reconciling', to: 'enabled', step: 'enable' }),
]);

const failure = (error) => ({ ok: false, error });

/** target is { handoverState, targetBackend }; targetBackend is required for pause. */
export function transition(record, expectedEpoch, target) {
  if (expectedEpoch !== record.epoch) return failure('STALE_EPOCH');
  const to = target.handoverState;
  if (to === 'admission_paused' && ['admission_paused', 'fenced', 'reconciling'].includes(record.handoverState)) {
    return failure('CONCURRENT_HANDOVER');
  }
  const edge = TRANSITIONS.find((entry) => entry.from === record.handoverState && entry.to === to);
  if (!edge || (edge.step === 'pause' && !target.targetBackend)) return failure('FORBIDDEN_TRANSITION');
  const next = { ...record, handoverState: to };
  if (edge.step === 'pause') {
    next.epoch += 1;
    next.targetBackend = target.targetBackend;
  }
  if (edge.step === 'enable') next.owningBackend = record.targetBackend;
  return { ok: true, record: next };
}

/** Epoch is checked before owner, then admission state. */
export function admit(record, backend, epoch) {
  if (epoch !== record.epoch) return failure('STALE_EPOCH');
  if (backend !== record.owningBackend) return failure('STALE_OWNER');
  if (!['active', 'enabled'].includes(record.handoverState)) return failure('ADMISSION_PAUSED');
  return { ok: true };
}
