import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeAlphaAllowList } from '../../apps/control-plane/native-alpha-allowlist.mjs';

test('ids file overrides environment and immediately reflects updates and withdrawals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-ids-'));
  const file = join(dir, 'ids.json');
  const env = { FUNCTIONS_NATIVE_ALPHA_IDS_FILE: file, FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: 'fallback' };
  try {
    assert.deepEqual(await nativeAlphaAllowList(env), []);
    assert.deepEqual(await nativeAlphaAllowList({ ...env, FUNCTIONS_NATIVE_ALPHA_IDS_FILE: dir }), []);
    await writeFile(file, JSON.stringify({ allowList: ['first'] }));
    assert.deepEqual(await nativeAlphaAllowList(env), ['first']);
    await writeFile(file, JSON.stringify({ allowList: ['second'] }));
    assert.deepEqual(await nativeAlphaAllowList(env), ['second']);
    for (const invalid of ['{', '{}', '{"allowList":[1]}', '{"allowList":[" "]}']) {
      await writeFile(file, invalid);
      assert.deepEqual(await nativeAlphaAllowList(env), []);
    }
    await rm(file);
    assert.deepEqual(await nativeAlphaAllowList(env), []);
    assert.deepEqual(await nativeAlphaAllowList({ FUNCTIONS_NATIVE_ALPHA_ALLOWLIST: ' first, second ' }), ['first', 'second']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
