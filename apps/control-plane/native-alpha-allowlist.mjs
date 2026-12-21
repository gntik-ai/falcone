import { readFile } from 'node:fs/promises';

// Read on every use so projected ConfigMap updates and withdrawals take effect immediately.
export async function nativeAlphaAllowList(env = process.env) {
  if (!env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE) {
    return String(env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST ?? '').split(',').map(id => id.trim()).filter(Boolean);
  }
  try {
    const value = JSON.parse(await readFile(env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE, 'utf8'));
    if (!Array.isArray(value?.allowList) || !value.allowList.every(id => typeof id === 'string' && id.trim() === id && id.length > 0)) return [];
    return value.allowList;
  } catch { return []; }
}
