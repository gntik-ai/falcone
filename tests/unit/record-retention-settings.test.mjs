import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readRecordRetentionSettings } from '../../packages/internal-contracts/src/record-retention.mjs';

test('retention defaults keep records and use report mode', () => {
  assert.deepEqual(readRecordRetentionSettings({}), { recordDays: 0, mode: 'report' });
});

test('retention accepts the minimum and maximum periods', () => {
  assert.deepEqual(readRecordRetentionSettings({ RECORD_RETENTION_DAYS: '7', RECORD_RETENTION_MODE: 'delete' }),
    { recordDays: 7, mode: 'delete' });
  assert.equal(readRecordRetentionSettings({ RECORD_RETENTION_DAYS: '3650' }).recordDays, 3650);
});

test('retention rejects invalid operator configuration', () => {
  for (const value of ['6', '3651', 'text', '', '-1', '7.5', ' 7', '7 ', '07', '1e2']) {
    assert.throws(() => readRecordRetentionSettings({ RECORD_RETENTION_DAYS: value }), /RECORD_RETENTION_DAYS/);
  }
  for (const value of ['unknown', '', 'DELETE']) {
    assert.throws(() => readRecordRetentionSettings({ RECORD_RETENTION_MODE: value }), /RECORD_RETENTION_MODE/);
  }
  assert.equal(readRecordRetentionSettings({ RECORD_RETENTION_DAYS: '0' }).recordDays, 0);
});

test('control-plane entrypoint rejects invalid retention before startup', () => {
  for (const entrypoint of ['apps/control-plane/server.mjs']) {
    const result = spawnSync(process.execPath, [entrypoint], {
      cwd: new URL('../../', import.meta.url),
      env: { ...process.env, RECORD_RETENTION_DAYS: '6', RECORD_RETENTION_MODE: 'report' },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.error, undefined, entrypoint);
    assert.equal(result.status, 1, entrypoint);
    assert.match(result.stderr, /RECORD_RETENTION_DAYS/, entrypoint);
  }
});
