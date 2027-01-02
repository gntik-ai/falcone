function days(env, name, { minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 7 } = {}) {
  const raw = env[name] ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`${name} must be an integer number of days`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (value !== 0 && value < minimum) || value > maximum) {
    throw new Error(`${name} must be 0 or between ${minimum} and ${maximum}`);
  }
  return value;
}

// Operator configuration only. Request parameters must never select retention policy.
export function readRecordRetentionSettings(env = process.env) {
  const recordDays = days(env, 'RECORD_RETENTION_DAYS', { minimum: 7, maximum: 3650 });
  const mode = env.RECORD_RETENTION_MODE ?? 'report';
  if (!['report', 'delete'].includes(mode)) throw new Error('RECORD_RETENTION_MODE must be report or delete');
  return Object.freeze({ recordDays, mode });
}
